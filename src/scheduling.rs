use tokio::runtime::{Builder, Runtime};

#[cfg(target_os = "macos")]
use dispatch2::{
    DispatchQoS, DispatchQueue, DispatchQueueAttr, DispatchRetained, GlobalQueueIdentifier,
};
#[cfg(target_os = "macos")]
use libc::qos_class_t::{self, QOS_CLASS_USER_INITIATED, QOS_CLASS_USER_INTERACTIVE};

/// Build the host runtime that drives the WebSocket readers, writers and input handling.
pub fn host_runtime() -> std::io::Result<Runtime> {
    let mut builder = Builder::new_multi_thread();
    #[cfg(target_os = "macos")]
    builder.on_thread_park(|| {
        // Only async workers park here. The start hook also runs on blocking threads
        // used for password verification, clipboard processing and file I/O.
        thread_local! {
            static PRIORITIZED: () = set_thread_qos(QOS_CLASS_USER_INITIATED);
        }
        PRIORITIZED.with(|_| ());
    });
    builder.enable_all().build()
}

#[cfg(target_os = "macos")]
fn set_thread_qos(class: qos_class_t) {
    // SAFETY: The class is a Darwin QoS constant and zero is a valid relative priority.
    let error = unsafe { libc::pthread_set_qos_class_self_np(class, 0) };
    if error != 0 {
        tracing::warn!(?class, error, "could not set thread QoS");
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn prioritize_pipeline() {
    set_thread_qos(QOS_CLASS_USER_INTERACTIVE);
}

#[cfg(target_os = "macos")]
pub(crate) fn capture_queue() -> DispatchRetained<DispatchQueue> {
    let target = DispatchQueue::global_queue(GlobalQueueIdentifier::QualityOfService(
        DispatchQoS::UserInteractive,
    ));
    // Reconfiguration relies on the serial ordering of ScreenCaptureKit callbacks.
    DispatchQueue::new_with_target(
        "dev.mirror.screencapture",
        DispatchQueueAttr::SERIAL,
        Some(&target),
    )
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::time::Duration;

    fn current_qos() -> qos_class_t {
        let mut class = qos_class_t::QOS_CLASS_UNSPECIFIED;
        // SAFETY: The calling thread is live and the optional priority output is omitted.
        let result = unsafe {
            libc::pthread_get_qos_class_np(libc::pthread_self(), &mut class, std::ptr::null_mut())
        };
        assert_eq!(result, 0);
        class
    }

    #[test]
    fn pipeline_thread_uses_interactive_qos() {
        let class = std::thread::spawn(|| {
            prioritize_pipeline();
            current_qos()
        })
        .join()
        .unwrap();
        assert!(matches!(class, QOS_CLASS_USER_INTERACTIVE), "{class:?}");
    }

    #[test]
    fn async_workers_use_user_initiated_qos_after_parking() {
        let runtime = host_runtime().unwrap();
        let class = runtime.block_on(async {
            tokio::spawn(async {
                // Let the runtime park and wake the task through its timer driver.
                tokio::time::sleep(Duration::from_millis(10)).await;
                current_qos()
            })
            .await
            .unwrap()
        });
        assert!(matches!(class, QOS_CLASS_USER_INITIATED), "{class:?}");
    }

    #[test]
    fn capture_callbacks_use_interactive_qos() {
        let (tx, rx) = std::sync::mpsc::channel();
        capture_queue().exec_async(move || {
            let _ = tx.send(current_qos());
        });
        let class = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(class, QOS_CLASS_USER_INTERACTIVE), "{class:?}");
    }
}
