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

@group(0) @binding(0) var srcTex: texture_external;
@group(0) @binding(1) var linearSampler: sampler;

@fragment
fn fs_passthrough(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(srcTex));
  let maxCoord = max(dims - vec2<i32>(1), vec2<i32>(0));
  let coord = clamp(vec2<i32>(pos.xy), vec2<i32>(0), maxCoord);
  let rgb = clamp(textureLoad(srcTex, coord).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(rgb, 1.0);
}

@fragment
fn fs_bilinear(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let rgb = clamp(
    textureSampleBaseClampToEdge(srcTex, linearSampler, uv).rgb,
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  return vec4<f32>(rgb, 1.0);
}

// 5-tap optimized Catmull-Rom bicubic filter using hardware bilinear taps.
@fragment
fn fs_catmull_rom(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let texSize = max(vec2<f32>(textureDimensions(srcTex)), vec2<f32>(1.0));
  let samplePos = uv * texSize;
  let texPos1 = floor(samplePos - 0.5) + 0.5;
  let f = samplePos - texPos1;

  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);

  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2<f32>(1e-5));

  let invTexSize = 1.0 / texSize;
  let texPos0 = (texPos1 - 1.0) * invTexSize;
  let texPos3 = (texPos1 + 2.0) * invTexSize;
  let texPos12 = (texPos1 + offset12) * invTexSize;

  let wtTop = w12.x * w0.y;
  let wtLeft = w0.x * w12.y;
  let wtCenter = w12.x * w12.y;
  let wtRight = w3.x * w12.y;
  let wtBottom = w12.x * w3.y;
  let wtSum = wtTop + wtLeft + wtCenter + wtRight + wtBottom;

  var result = vec3<f32>(0.0);
  result += textureSampleBaseClampToEdge(srcTex, linearSampler, vec2<f32>(texPos12.x, texPos0.y)).rgb * wtTop;
  result += textureSampleBaseClampToEdge(srcTex, linearSampler, vec2<f32>(texPos0.x, texPos12.y)).rgb * wtLeft;
  result += textureSampleBaseClampToEdge(srcTex, linearSampler, vec2<f32>(texPos12.x, texPos12.y)).rgb * wtCenter;
  result += textureSampleBaseClampToEdge(srcTex, linearSampler, vec2<f32>(texPos3.x, texPos12.y)).rgb * wtRight;
  result += textureSampleBaseClampToEdge(srcTex, linearSampler, vec2<f32>(texPos12.x, texPos3.y)).rgb * wtBottom;

  let rgb = clamp(result / max(wtSum, 1e-5), vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(rgb, 1.0);
}
