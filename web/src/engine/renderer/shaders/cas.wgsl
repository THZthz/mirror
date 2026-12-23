struct VertexOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOut {
  let x = f32((idx & 1u) << 2u) - 1.0;
  let y = f32((idx & 2u) << 1u) - 1.0;
  var out: VertexOut;
  out.pos = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>((x + 1.0) * 0.5, (1.0 - y) * 0.5);
  return out;
}

struct CasParams {
  sharpness: f32,
  is_resize_stretch: f32,
  _pad0: f32,
  _pad1: f32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var<uniform> params: CasParams;

fn loadClamped(coord: vec2<i32>, maxCoord: vec2<i32>) -> vec3<f32> {
  return textureLoad(srcTex, clamp(coord, vec2<i32>(0), maxCoord), 0).rgb;
}

// AMD FidelityFX Contrast Adaptive Sharpening operating directly in sRGB perceptual space.
@fragment
fn fs_main(@builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  if (params.is_resize_stretch > 0.5) {
    let stretched = clamp(textureSample(srcTex, linearSampler, uv).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
    return vec4<f32>(stretched, 1.0);
  }

  let dims = vec2<i32>(textureDimensions(srcTex, 0));
  let maxCoord = max(dims - vec2<i32>(1), vec2<i32>(0));
  let c = clamp(vec2<i32>(pos.xy), vec2<i32>(0), maxCoord);
  let e = loadClamped(c, maxCoord);

  let sharpness = clamp(params.sharpness, 0.0, 1.0);
  if (sharpness <= 0.001) {
    return vec4<f32>(clamp(e, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
  }

  let a = loadClamped(c + vec2<i32>(-1, -1), maxCoord);
  let b = loadClamped(c + vec2<i32>( 0, -1), maxCoord);
  let cTop = loadClamped(c + vec2<i32>( 1, -1), maxCoord);
  let d = loadClamped(c + vec2<i32>(-1,  0), maxCoord);
  let f = loadClamped(c + vec2<i32>( 1,  0), maxCoord);
  let g = loadClamped(c + vec2<i32>(-1,  1), maxCoord);
  let h = loadClamped(c + vec2<i32>( 0,  1), maxCoord);
  let i = loadClamped(c + vec2<i32>( 1,  1), maxCoord);

  var mnRGB = min(min(d, e), min(f, min(b, h)));
  let mnRGB2 = min(mnRGB, min(min(a, cTop), min(g, i)));
  mnRGB += mnRGB2;

  var mxRGB = max(max(d, e), max(f, max(b, h)));
  let mxRGB2 = max(mxRGB, max(max(a, cTop), max(g, i)));
  mxRGB += mxRGB2;

  let rcpMRGB = 1.0 / max(mxRGB, vec3<f32>(1e-5));
  var ampRGB = clamp(min(mnRGB, vec3<f32>(2.0) - mxRGB) * rcpMRGB, vec3<f32>(0.0), vec3<f32>(1.0));
  ampRGB = sqrt(ampRGB);

  // Smoothly ramp negative lobe peak from 0 at sharpness=0 to -1/5 at sharpness=1.
  let peak = -0.2 * sharpness;
  let wRGB = ampRGB * peak;
  let rcpWeightRGB = 1.0 / (vec3<f32>(1.0) + 4.0 * wRGB);

  let outRGB = clamp(
    (b * wRGB + d * wRGB + f * wRGB + h * wRGB + e) * rcpWeightRGB,
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  return vec4<f32>(outRGB, 1.0);
}
