import { Filter, GlProgram, UniformGroup, defaultFilterVert } from 'pixi.js';

/**
 * 对比度自适应锐化滤镜（基于 AMD FidelityFX CAS 思想）
 * 专门针对录屏中的代码、文字、高对比度 UI 边缘进行无振铃锐化，
 * 显著改善 Padding 缩小或 Zoom 放大后的文字模糊问题，仅需 5 次纹理采样，GPU 开销极低。
 */
const casFragment = `
in vec2 vTextureCoord;
out vec4 finalColor;

uniform sampler2D uTexture;
uniform vec4 uInputSize;
uniform float uSharpness;

void main(void) {
    vec2 texel = uInputSize.zw;

    vec4 center = texture(uTexture, vTextureCoord);
    if (uSharpness <= 0.001) {
        finalColor = center;
        return;
    }

    vec3 a = texture(uTexture, vTextureCoord + vec2(0.0, -texel.y)).rgb;
    vec3 b = texture(uTexture, vTextureCoord + vec2(-texel.x, 0.0)).rgb;
    vec3 c = center.rgb;
    vec3 d = texture(uTexture, vTextureCoord + vec2(texel.x, 0.0)).rgb;
    vec3 e = texture(uTexture, vTextureCoord + vec2(0.0, texel.y)).rgb;

    // 计算局部亮度极值，自适应限制锐化强度，防止高对比度文字出现白边振铃
    vec3 minRGB = min(min(min(a, b), min(d, e)), c);
    vec3 maxRGB = max(max(max(a, b), max(d, e)), c);

    vec3 rcpM = 1.0 / max(maxRGB, vec3(0.0001));
    vec3 amp = clamp(min(minRGB, 2.0 - maxRGB) * rcpM, 0.0, 1.0);
    amp = sqrt(amp);

    // CAS 负权重：uSharpness 范围 [0, 1]，对应权重 [-0.125, -0.2]
    float peak = -1.0 / mix(8.0, 5.0, clamp(uSharpness, 0.0, 1.0));
    vec3 w = amp * peak;

    vec3 rcpWeight = 1.0 / (1.0 + 4.0 * w);
    vec3 sharpened = clamp(((a + b + d + e) * w + c) * rcpWeight, 0.0, 1.0);

    finalColor = vec4(sharpened, center.a);
}
`;

export class CasSharpenFilter extends Filter {
  constructor(sharpness = 0.45) {
    const glProgram = GlProgram.from({
      vertex: defaultFilterVert,
      fragment: casFragment,
      name: 'cas-sharpen-filter',
    });

    const casUniforms = new UniformGroup({
      uSharpness: { value: sharpness, type: 'f32' },
    });

    super({
      glProgram,
      resources: {
        casUniforms,
      },
    });
  }

  get sharpness(): number {
    return this.resources.casUniforms.uniforms.uSharpness;
  }

  set sharpness(value: number) {
    this.resources.casUniforms.uniforms.uSharpness = value;
  }
}
