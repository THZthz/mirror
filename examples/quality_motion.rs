//! Synthetic desktop encoder quality probe. No capture permission or desktop content required.
use mirror::capture::{CapturedFrame, FrameBuffer, FrameOrigin};
use mirror::encode::{EncoderConfig, VideoCodec, create_platform_encoder};
use std::{env, fs, io::Write, path::Path, time::Instant};

const W: usize = 2880;
const H: usize = 1620;
const WW: usize = 1440;
const WH: usize = 900;
const FPS: u32 = 60;
const FRAMES: usize = 240;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter("mirror=debug")
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<_> = env::args().collect();
    let dir = Path::new(&args[1]);
    let codec = match args[2].as_str() {
        "h264" => VideoCodec::H264,
        "hevc" => VideoCodec::Hevc420,
        _ => panic!("codec"),
    };
    let avg: u32 = args[3].parse()?;
    let max: u32 = args[4].parse()?;
    let dynamic = args.get(5).is_some_and(|s| s == "dynamic");
    let label = if dynamic {
        format!("{}-dynamic", args[2])
    } else {
        format!("{}-{}", args[2], avg)
    };
    let bg = fs::read(dir.join("background.bgra"))?;
    let window = fs::read(dir.join("window.bgra"))?;
    assert_eq!(bg.len(), W * H * 4);
    assert_eq!(window.len(), WW * WH * 4);
    let config = EncoderConfig {
        width: W as u32,
        height: H as u32,
        fps: FPS,
        bitrate_kbps: avg,
        max_bitrate_kbps: max,
        codec,
        max_allowed_frame_qp: None,
        allow_software_fallback: false,
    };
    let mut enc = create_platform_encoder(config)?;
    let mut stream = fs::File::create(dir.join(format!("{label}.{}", args[2])))?;
    let mut log = fs::File::create(dir.join(format!("{label}.csv")))?;
    writeln!(log, "seq,timestamp_us,bytes,keyframe,encode_ms")?;
    for i in 0..FRAMES {
        if dynamic && i == 60 {
            enc.update_bitrate(1260, 1800)?;
        }
        if dynamic && i == 180 {
            enc.update_bitrate(avg, max)?;
        }
        let t = i.saturating_sub(60).min(119);
        let x = 180 + (t * 11) % 1120;
        let y = 200 + (t * 5) % 420;
        let mut data = bg.clone();
        for row in 0..WH {
            let dest = ((y + row) * W + x) * 4;
            data[dest..dest + WW * 4].copy_from_slice(&window[row * WW * 4..(row + 1) * WW * 4]);
        }
        let frame = CapturedFrame {
            seq: i as u64,
            timestamp_us: i as u64 * 1_000_000 / u64::from(FPS),
            width: W as u32,
            height: H as u32,
            origin: FrameOrigin::Live,
            force_idr: i == 195,
            buffer: FrameBuffer::BgraBytes {
                stride: (W * 4) as u32,
                data,
            },
        };
        let start = Instant::now();
        let out = enc.encode(&frame)?;
        let ms = start.elapsed().as_secs_f64() * 1000.;
        assert!(out.len() <= 1, "unexpected frame backlog {i}");
        if let Some(encoded) = out.first() {
            assert_eq!(encoded.timestamp_us, frame.timestamp_us);
            stream.write_all(&encoded.data)?;
            writeln!(
                log,
                "{i},{},{},{},{ms:.3}",
                encoded.timestamp_us,
                encoded.data.len(),
                encoded.keyframe
            )?;
        } else {
            writeln!(log, "{i},{},0,false,{ms:.3}", frame.timestamp_us)?;
        }
    }
    assert!(enc.flush()?.is_empty());
    println!("{label}: {}", enc.codec_string());
    Ok(())
}
