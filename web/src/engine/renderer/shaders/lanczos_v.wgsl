struct VertexOut {
  @builtin(position) pos: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOut {
  let x = f32((idx & 1u) << 2u) - 1.0;
  let y = f32((idx & 2u) << 1u) - 1.0;
  var out: VertexOut;
  out.pos = vec4<f32>(x, y, 0.0, 1.0);
  return out;
}

struct LanczosParams {
  dst_dim: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: LanczosParams;

const PI: f32 = 3.14159265358979323846;

fn lanczos2(x: f32) -> f32 {
  let ax = abs(x);
  if (ax < 1e-5) {
    return 1.0;
  }
  if (ax >= 2.0) {
    return 0.0;
  }
  let pix = PI * ax;
  let halfPix = 0.5 * pix;
  return (sin(pix) / pix) * (sin(halfPix) / halfPix);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(srcTex, 0));
  let maxX = max(dims.x - 1, 0);
  let maxY = max(dims.y - 1, 0);
  let srcH = max(f32(dims.y), 1.0);
  let dstH = max(params.dst_dim, 1.0);

  let ratio = srcH / dstH;
  let filterScale = clamp(ratio, 1.0, 8.0);
  let radius = 2.0 * filterScale;
  let srcCenter = pos.y * ratio - 0.5;
  let x = clamp(i32(pos.x), 0, maxX);

  let startIdx = i32(floor(srcCenter - radius));
  let endIdx = i32(ceil(srcCenter + radius));

  var accum = vec3<f32>(0.0);
  var weightSum = 0.0;

  for (var i = startIdx; i <= endIdx; i = i + 1) {
    let w = lanczos2((f32(i) - srcCenter) / filterScale);
    if (w != 0.0) {
      let sy = clamp(i, 0, maxY);
      accum += textureLoad(srcTex, vec2<i32>(x, sy), 0).rgb * w;
      weightSum += w;
    }
  }

  let rawRgb = select(vec3<f32>(0.0), accum / weightSum, abs(weightSum) > 1e-6);
  let rgb = clamp(rawRgb, vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(rgb, 1.0);
}
