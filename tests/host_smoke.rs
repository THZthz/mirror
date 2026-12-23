//! Local Apple Silicon host smoke tests (requires Screen Recording & Accessibility TCC).
//! Run with: `cargo test --test host_smoke -- --ignored --nocapture`

#[cfg(target_os = "macos")]
mod macos_smoke {
    use std::time::{Duration, Instant};

    use mirror::capture::CaptureSource;
    use mirror::capture::macos::ScreenCaptureKitSource;
    use mirror::capture::power::DisplayWakeGuard;
    use mirror::config::ColorRange;
    use mirror::encode::videotoolbox::VideoToolboxEncoder;
    use mirror::encode::{EncoderConfig, VideoEncoder};

    #[test]
    #[ignore = "requires local macOS power management"]
    fn power_assertion_guard_acquires_and_releases() {
        let guard = DisplayWakeGuard::acquire("Mirror host smoke test");
        assert!(guard.is_active(), "expected active IOPMAssertion");
        drop(guard);
    }

    #[test]
    #[ignore = "requires macOS Screen Recording TCC permission"]
    fn live_capture_and_hardware_encode_benchmark_5s() {
        let mut capture = ScreenCaptureKitSource::start(60, true, ColorRange::Full)
            .expect("start ScreenCaptureKit main display");
        let geom = capture.geometry();
        println!(
            "Capturing main display: {}x{} px ({}x{} pt @ {}x)",
            geom.pixel_width,
            geom.pixel_height,
            geom.logical_width,
            geom.logical_height,
            geom.scale_factor
        );

        let cfg = EncoderConfig::default_h264(geom.pixel_width, geom.pixel_height);
        let mut encoder = VideoToolboxEncoder::new(cfg).expect("hardware VideoToolbox encoder");

        let start = Instant::now();
        let mut encode_latencies_ms = Vec::new();
        let mut total_bytes: usize = 0;
        let mut keyframes: usize = 0;

        while start.elapsed() < Duration::from_secs(5) {
            if let Some(frame) = capture
                .next_frame(Duration::from_millis(50))
                .expect("capture frame")
            {
                let t0 = Instant::now();
                let encoded = encoder.encode(&frame).expect("encode frame");
                let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
                for pkt in encoded {
                    encode_latencies_ms.push(elapsed_ms);
                    total_bytes += pkt.data.len();
                    if pkt.keyframe {
                        keyframes += 1;
                    }
                }
            }
        }

        assert!(
            !encode_latencies_ms.is_empty(),
            "expected at least 1 captured and encoded frame in 5s"
        );
        encode_latencies_ms.sort_by(|a, b| a.total_cmp(b));
        let p95_idx = ((encode_latencies_ms.len() as f64) * 0.95) as usize;
        let p95 = encode_latencies_ms[p95_idx.min(encode_latencies_ms.len() - 1)];
        let elapsed_s = start.elapsed().as_secs_f64();
        let fps = encode_latencies_ms.len() as f64 / elapsed_s;
        let mbps = (total_bytes as f64 * 8.0) / elapsed_s / 1_000_000.0;

        println!(
            "Smoke benchmark: {} frames in {:.2}s ({:.1} fps), {} keyframes, {:.2} Mbps, encode p95={:.2} ms, codec={}",
            encode_latencies_ms.len(),
            elapsed_s,
            fps,
            keyframes,
            mbps,
            p95,
            encoder.codec_string()
        );
        assert!(keyframes >= 1, "expected at least 1 IDR keyframe");
    }
}
