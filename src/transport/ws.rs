//! Axum adapters for the single-socket and attached-video WebSocket endpoints.
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, close_code};
use bytes::Bytes;
use futures_util::{Sink, SinkExt, StreamExt};
use tokio::sync::oneshot;

use super::{
    ControlQueue, HEARTBEAT_TIMEOUT, Incoming, Session, SessionEnd, SessionWriter, VideoQueue,
    WriterExit, run_control_writer, run_session, run_video_writer,
};

/// RFC 6455 limit for WebSocket Close frame reason text (125-byte payload minus 2-byte code).
const MAX_WS_CLOSE_REASON_BYTES: usize = 123;

/// A normal close tells the displaced viewer to stop reconnecting.
pub(crate) fn preempted_close_frame() -> CloseFrame {
    CloseFrame {
        code: close_code::NORMAL,
        reason: "Another connection took over this session".into(),
    }
}

pub(crate) struct SessionSockets {
    pub control: WebSocket,
    pub video: Option<oneshot::Receiver<WebSocket>>,
}

/// Stop new handoffs and include a socket already delivered during cancellation.
fn take_pending_video(receiver: &mut Option<oneshot::Receiver<WebSocket>>) -> Option<WebSocket> {
    let mut receiver = receiver.take()?;
    receiver.close();
    receiver.try_recv().ok()
}

/// Flush both close frames concurrently, even if one TCP connection is backpressured.
async fn close_sockets<S: Sink<Message> + Unpin>(
    mut control: S,
    video: Option<S>,
    frame: CloseFrame,
) {
    let _ = tokio::time::timeout(Duration::from_millis(500), async {
        let _ = tokio::join!(control.send(Message::Close(Some(frame.clone()))), async {
            if let Some(mut video) = video {
                let _ = video.send(Message::Close(Some(frame))).await;
            }
        });
    })
    .await;
}

type WsSink = futures_util::stream::SplitSink<WebSocket, Message>;

pub(crate) fn close_frame(reason: SessionEnd) -> CloseFrame {
    let reason = match reason {
        SessionEnd::Preempted => return preempted_close_frame(),
        SessionEnd::Closed => "Streaming channel closed".to_owned(),
        SessionEnd::Failed(reason) => reason,
    };
    CloseFrame {
        code: close_code::ERROR,
        reason: crate::protocol::truncate_utf8_at_char_boundary(&reason, MAX_WS_CLOSE_REASON_BYTES)
            .to_owned()
            .into(),
    }
}

pub(crate) async fn run_wss_session(sockets: SessionSockets, session: Session) {
    let (control, incoming) = sockets.control.split();
    let reader = incoming.map(|item| {
        item.map(|message| match message {
            Message::Binary(data) => Incoming::Data(data),
            Message::Close(_) => Incoming::Closed,
            // Axum automatically responds to WebSocket pings.
            Message::Ping(_) | Message::Pong(_) | Message::Text(_) => Incoming::Activity,
        })
        .map_err(|err| err.to_string())
    });
    let writer = WsWriter {
        control,
        pending: sockets.video,
        video: None,
    };
    run_session(reader, writer, session).await;
}

struct WsWriter {
    control: WsSink,
    pending: Option<oneshot::Receiver<WebSocket>>,
    video: Option<WsSink>,
}

fn binary_sink(sink: &mut WsSink) -> impl Sink<Bytes, Error = axum::Error> + Unpin {
    sink.with(|data| std::future::ready(Ok(Message::Binary(data))))
}

impl SessionWriter for WsWriter {
    async fn write(
        &mut self,
        control: ControlQueue,
        video: VideoQueue,
        ready: oneshot::Sender<()>,
    ) -> WriterExit {
        let mut sink = binary_sink(&mut self.control);
        if let Some(receiver) = self.pending.as_mut() {
            let profile = video.generation.clone();
            tokio::select! {
                result = run_control_writer(&mut sink, control, profile) => result,
                result = run_video_channel(receiver, &mut self.video, ready, video) => result,
            }
        } else {
            let _ = ready.send(());
            run_video_writer(&mut sink, Some(control), video).await
        }
    }

    async fn close(mut self, reason: SessionEnd) {
        if self.video.is_none() {
            self.video = take_pending_video(&mut self.pending).map(|socket| socket.split().0);
        }
        close_sockets(self.control, self.video, close_frame(reason)).await;
    }
}

async fn run_video_channel(
    receiver: &mut oneshot::Receiver<WebSocket>,
    sink: &mut Option<WsSink>,
    ready: oneshot::Sender<()>,
    video: VideoQueue,
) -> WriterExit {
    let Ok(Ok(socket)) = tokio::time::timeout(HEARTBEAT_TIMEOUT, receiver).await else {
        return ("video_attachment_timeout", None);
    };
    let (sender, mut incoming) = socket.split();
    let mut sink = binary_sink(sink.insert(sender));
    let _ = ready.send(());
    tokio::select! {
        result = run_video_writer(&mut sink, None, video) => result,
        _ = async {
            // Axum handles WebSocket ping/pong. Application messages belong on control.
            while matches!(incoming.next().await, Some(Ok(Message::Ping(_) | Message::Pong(_)))) {}
        } => ("video_disconnected", None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_utf8_bytes_respects_char_boundaries_and_limit() {
        let ascii = "a".repeat(150);
        assert_eq!(
            crate::protocol::truncate_utf8_at_char_boundary(&ascii, MAX_WS_CLOSE_REASON_BYTES)
                .len(),
            123
        );

        let multi = format!("{}é", "x".repeat(122));
        let truncated =
            crate::protocol::truncate_utf8_at_char_boundary(&multi, MAX_WS_CLOSE_REASON_BYTES);
        assert!(truncated.len() <= MAX_WS_CLOSE_REASON_BYTES);
        assert_eq!(truncated.len(), 122);
        assert!(truncated.is_ascii());
    }
}
