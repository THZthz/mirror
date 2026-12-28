use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, watch};
use tokio::time::{MissedTickBehavior, interval};

use crate::cursor::{CURSOR_CACHE_SIZE, CursorKind, CursorProvider, CursorSnapshot};
use crate::protocol::{CursorMode, WireMessage};

#[derive(Default)]
struct CursorSync {
    last: Option<(bool, u64)>,
    shapes: VecDeque<u64>,
}

impl CursorSync {
    fn publish(&mut self, snapshot: CursorSnapshot, control: &mpsc::Sender<WireMessage>) {
        let key = (snapshot.visible, snapshot.shape_id());
        if self.last == Some(key) {
            return;
        }

        let mut shape_id = 0;
        let mut shape = None;
        if let CursorKind::CustomPng {
            width,
            height,
            hotspot_x,
            hotspot_y,
            png_bytes,
        } = snapshot.kind()
        {
            shape_id = snapshot.shape_id();
            if !self.shapes.contains(&shape_id) {
                shape = Some(WireMessage::CursorShape {
                    shape_id,
                    width: *width,
                    height: *height,
                    hotspot_x: *hotspot_x,
                    hotspot_y: *hotspot_y,
                    png_bytes: png_bytes.clone(),
                });
            }
        }

        // Reserve both slots together. A busy writer leaves the current snapshot eligible for retry.
        let state = WireMessage::CursorState {
            visible: snapshot.visible,
            css_kind: snapshot.kind().css_kind(),
            shape_id,
        };
        let count = 1 + usize::from(shape.is_some());
        let Ok(slots) = control.try_reserve_many(count) else {
            return;
        };
        for (slot, message) in slots.zip(shape.into_iter().chain([state])) {
            slot.send(message);
        }
        if shape_id != 0 {
            self.shapes.retain(|&id| id != shape_id);
            self.shapes.push_front(shape_id);
            self.shapes.truncate(CURSOR_CACHE_SIZE);
        }
        self.last = Some(key);
    }
}

pub(super) async fn sync(
    provider: Arc<dyn CursorProvider>,
    mut mode: watch::Receiver<CursorMode>,
    control: mpsc::Sender<WireMessage>,
) {
    let mut sync = CursorSync::default();
    let mut ticks = interval(Duration::from_millis(33));
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut local = *mode.borrow_and_update() == CursorMode::Local;
    loop {
        tokio::select! {
            biased;
            changed = mode.changed() => {
                if changed.is_err() { return; }
                local = *mode.borrow_and_update() == CursorMode::Local;
                sync.last = None;
                ticks.reset_immediately();
            }
            _ = ticks.tick(), if local => {
                let provider = provider.clone();
                let Ok(snapshot) = tokio::task::spawn_blocking(move || provider.snapshot()).await else {
                    continue;
                };
                // Discard results from a different mode, including a rapid switch away and back.
                if matches!(mode.has_changed(), Ok(false)) {
                    sync.publish(snapshot, &control);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cursor::test_png;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::time::{sleep, timeout};

    fn custom(visible: bool, hotspot_x: u16) -> CursorSnapshot {
        CursorSnapshot::new(
            visible,
            CursorKind::CustomPng {
                width: 3,
                height: 2,
                hotspot_x,
                hotspot_y: 1,
                png_bytes: test_png(),
            },
        )
    }

    #[test]
    fn retries_a_whole_shape_and_state_pair_and_deduplicates_snapshots() {
        let (tx, mut rx) = mpsc::channel(2);
        let mut sync = CursorSync::default();
        let shape = custom(true, 1);
        let id = shape.shape_id();
        tx.try_send(WireMessage::KeyFrameRequest).unwrap();
        sync.publish(shape.clone(), &tx);
        assert_eq!(rx.try_recv().unwrap(), WireMessage::KeyFrameRequest);
        assert!(rx.is_empty());
        sync.publish(shape.clone(), &tx);
        assert!(
            matches!(rx.try_recv(), Ok(WireMessage::CursorShape { shape_id, .. }) if shape_id == id)
        );
        let visible = WireMessage::CursorState {
            visible: true,
            css_kind: 0,
            shape_id: id,
        };
        assert_eq!(rx.try_recv().unwrap(), visible);
        sync.publish(shape.clone(), &tx);
        assert!(rx.is_empty());
        sync.publish(custom(false, 1), &tx);
        assert_eq!(
            rx.try_recv().unwrap(),
            WireMessage::CursorState {
                visible: false,
                css_kind: 0,
                shape_id: id,
            }
        );
        sync.publish(custom(true, 0), &tx);
        assert!(matches!(
            rx.try_recv(),
            Ok(WireMessage::CursorShape { hotspot_x: 0, .. })
        ));
        rx.try_recv().unwrap();
        sync.publish(shape, &tx);
        assert_eq!(rx.try_recv().unwrap(), visible);
        assert!(rx.is_empty());
    }

    #[test]
    fn cached_references_refresh_recency_before_eviction() {
        let (tx, mut rx) = mpsc::channel(8);
        let mut sync = CursorSync::default();
        let first = custom(true, 0);
        let second = custom(true, 1);
        sync.shapes.extend(1..=(CURSOR_CACHE_SIZE - 2) as u64);
        sync.shapes.extend([second.shape_id(), first.shape_id()]);
        sync.publish(first, &tx);
        assert!(matches!(rx.try_recv(), Ok(WireMessage::CursorState { .. })));
        sync.publish(custom(true, 2), &tx);
        assert_eq!(sync.shapes.len(), CURSOR_CACHE_SIZE);
        assert!(!sync.shapes.contains(&second.shape_id()));
        sync.publish(second.clone(), &tx);
        assert_eq!(sync.shapes.front(), Some(&second.shape_id()));
        assert_eq!(rx.len(), 4);
    }

    #[tokio::test]
    async fn failed_sample_does_not_interrupt_native_cursor_updates() {
        struct IntermittentProvider(AtomicUsize);
        impl CursorProvider for IntermittentProvider {
            fn snapshot(&self) -> CursorSnapshot {
                let kind = match self.0.fetch_add(1, Ordering::Relaxed) {
                    0 | 2 => CursorKind::Text,
                    1 => panic!("cursor sampling task failed"),
                    3 => CursorKind::Pointer,
                    _ => CursorKind::Default,
                };
                CursorSnapshot::new(true, kind)
            }
        }

        let provider = Arc::new(IntermittentProvider(AtomicUsize::new(0)));
        let (mode, rx) = watch::channel(CursorMode::Local);
        let (control, mut messages) = mpsc::channel(8);
        let task = tokio::spawn(sync(provider, rx, control));
        for css_kind in [1, 2, 0] {
            assert_eq!(
                timeout(Duration::from_secs(2), messages.recv())
                    .await
                    .unwrap(),
                Some(WireMessage::CursorState {
                    visible: true,
                    css_kind,
                    shape_id: 0
                })
            );
        }
        drop(mode);
        task.await.unwrap();
    }

    #[tokio::test]
    async fn samples_only_in_local_mode_and_refreshes_state_on_resume() {
        #[derive(Default)]
        struct CountingProvider(AtomicUsize);
        impl CursorProvider for CountingProvider {
            fn snapshot(&self) -> CursorSnapshot {
                self.0.fetch_add(1, Ordering::Relaxed);
                CursorSnapshot::default()
            }
        }
        let provider = Arc::new(CountingProvider::default());
        let (mode, rx) = watch::channel(CursorMode::Embedded);
        let (control, mut messages) = mpsc::channel(8);
        let task = tokio::spawn(sync(provider.clone(), rx, control));
        sleep(Duration::from_millis(70)).await;
        assert_eq!(provider.0.load(Ordering::Relaxed), 0);
        mode.send_replace(CursorMode::Local);
        let initial = timeout(Duration::from_secs(2), messages.recv())
            .await
            .unwrap()
            .unwrap();
        sleep(Duration::from_millis(80)).await;
        assert!(messages.is_empty());
        mode.send_replace(CursorMode::Embedded);
        sleep(Duration::from_millis(50)).await;
        let stopped = provider.0.load(Ordering::Relaxed);
        sleep(Duration::from_millis(80)).await;
        assert_eq!(provider.0.load(Ordering::Relaxed), stopped);
        mode.send_replace(CursorMode::Local);
        let resumed = timeout(Duration::from_secs(2), messages.recv())
            .await
            .unwrap();
        assert_eq!(resumed, Some(initial));
        drop(mode);
        timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap();
    }
}
