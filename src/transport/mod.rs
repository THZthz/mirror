#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameDecision {
    Send,
    DropAndRequestIdr,
    DropWaitingForIdr,
}

/// Drop-until-IDR state machine for TCP/WSS congestion control.
///
/// Once any P-frame is dropped due to send-queue backpressure, all subsequent P-frames
/// MUST be dropped until a freshly generated IDR keyframe arrives to prevent WebCodecs
/// reference-frame corruption.
#[derive(Debug, Default)]
pub struct DropUntilIdrController {
    waiting_for_idr: bool,
}

impl DropUntilIdrController {
    pub fn new() -> Self {
        Self {
            waiting_for_idr: false,
        }
    }

    pub fn is_waiting_for_idr(&self) -> bool {
        self.waiting_for_idr
    }

    pub fn evaluate(&mut self, is_keyframe: bool, congested: bool) -> FrameDecision {
        if is_keyframe {
            self.waiting_for_idr = false;
            return FrameDecision::Send;
        }

        if self.waiting_for_idr {
            return FrameDecision::DropWaitingForIdr;
        }

        if congested {
            self.waiting_for_idr = true;
            return FrameDecision::DropAndRequestIdr;
        }

        FrameDecision::Send
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drops_all_p_frames_until_next_idr() {
        let mut ctrl = DropUntilIdrController::new();
        assert_eq!(ctrl.evaluate(true, false), FrameDecision::Send);
        assert_eq!(ctrl.evaluate(false, false), FrameDecision::Send);

        // Congestion triggers first drop and IDR request.
        assert_eq!(ctrl.evaluate(false, true), FrameDecision::DropAndRequestIdr);
        assert!(ctrl.is_waiting_for_idr());

        // Even if congestion clears, subsequent P-frames must still be dropped.
        assert_eq!(
            ctrl.evaluate(false, false),
            FrameDecision::DropWaitingForIdr
        );

        // Next IDR resets the state machine.
        assert_eq!(ctrl.evaluate(true, false), FrameDecision::Send);
        assert!(!ctrl.is_waiting_for_idr());
        assert_eq!(ctrl.evaluate(false, false), FrameDecision::Send);
    }
}
