'use client';

import * as React from 'react';
import { cn } from '@/lib/utils/cn';

export type VoiceOrbState =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted';

export type VoiceOrbPalette = 'cobalt' | 'emerald';

export interface VoiceOrbProps {
  state?: VoiceOrbState;
  /** Live audio level 0..1 */
  level?: number;
  /** Diameter in px (default 64) */
  size?: number;
  palette?: VoiceOrbPalette;
  className?: string;
  label?: string;
}

const PALETTE_COLORS: Record<VoiceOrbPalette, [number, number, number][]> = {
  cobalt: [
    [0.16, 0.44, 0.96],
    [0.36, 0.68, 1.0],
    [0.08, 0.26, 0.72],
  ],
  emerald: [
    [0.14, 0.72, 0.52],
    [0.28, 0.88, 0.68],
    [0.08, 0.48, 0.34],
  ],
};

interface OrbParams {
  speed: number;
  amplitude: number;
  glow: number;
  brightness: number;
  pulse: number;
  saturation: number;
}

const STATE_PARAMS: Record<VoiceOrbState, OrbParams> = {
  idle: { speed: 0.16, amplitude: 0.04, glow: 0.18, brightness: 0.6, pulse: 0.0, saturation: 0.75 },
  connecting: { speed: 0.5, amplitude: 0.1, glow: 0.45, brightness: 0.78, pulse: 1.0, saturation: 0.9 },
  listening: { speed: 0.42, amplitude: 0.15, glow: 0.55, brightness: 0.88, pulse: 0.0, saturation: 1.0 },
  thinking: { speed: 0.95, amplitude: 0.22, glow: 0.72, brightness: 0.94, pulse: 0.4, saturation: 0.95 },
  speaking: { speed: 1.35, amplitude: 0.32, glow: 0.88, brightness: 1.0, pulse: 0.0, saturation: 1.0 },
  muted: { speed: 0.06, amplitude: 0.015, glow: 0.08, brightness: 0.38, pulse: 0.0, saturation: 0.2 },
};

const VERT_SRC = `#version 300 es
in vec2 a_position;
out vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform float u_time;
uniform float u_speed;
uniform float u_amplitude;
uniform float u_glow;
uniform float u_brightness;
uniform float u_pulse;
uniform float u_saturation;
uniform vec3 u_color0;
uniform vec3 u_color1;
uniform vec3 u_color2;

vec3 mod289(vec3 x) { return x - floor(x / 289.0) * 289.0; }
vec4 mod289(vec4 x) { return x - floor(x / 289.0) * 289.0; }
vec4 permute(vec4 x) { return mod289((x * 34.0 + 1.0) * x); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }

float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  vec3 i = floor(v + dot(v, vec3(C.y)));
  vec3 x0 = v - i + dot(i, vec3(C.x));
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g, l.zxy);
  vec3 i2 = max(g, l.zxy);
  vec3 x1 = x0 - i1 + C.x;
  vec3 x2 = x0 - i2 + C.y;
  vec3 x3 = x0 - 0.5;
  i = mod289(i);
  vec4 p = permute(permute(permute(
    i.z + vec4(0.0, i1.z, i2.z, 1.0))
    + i.y + vec4(0.0, i1.y, i2.y, 1.0))
    + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  vec4 j = p - 49.0 * floor(p / 49.0);
  vec4 x_ = floor(j / 7.0);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = (x_ * 2.0 + 0.5) / 7.0 - 1.0;
  vec4 y = (y_ * 2.0 + 0.5) / 7.0 - 1.0;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 g0 = vec3(a0.xy, h.x);
  vec3 g1 = vec3(a0.zw, h.y);
  vec3 g2 = vec3(a1.xy, h.z);
  vec3 g3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(g0,g0), dot(g1,g1), dot(g2,g2), dot(g3,g3)));
  g0 *= norm.x; g1 *= norm.y; g2 *= norm.z; g3 *= norm.w;
  vec4 m = max(0.6 - vec4(dot(x0,x0), dot(x1,x1), dot(x2,x2), dot(x3,x3)), 0.0);
  m = m * m;
  return 42.0 * dot(m * m, vec4(dot(g0,x0), dot(g1,x1), dot(g2,x2), dot(g3,x3)));
}

void main() {
  vec2 uv = v_uv * 2.0 - 1.0;
  float dist = length(uv);
  float t = u_time * u_speed;

  float radius = 0.44;
  float circle = 1.0 - smoothstep(radius - 0.008, radius + 0.008, dist);

  if (circle < 0.001) {
    float glowDist = dist - radius;
    float glow = exp(-glowDist * 12.0) * u_glow * 0.4;
    vec3 glowColor = mix(u_color0, u_color1, 0.5);
    fragColor = vec4(glowColor * glow, glow);
    return;
  }

  float n1 = snoise(vec3(uv * 2.0, t * 0.6)) * 0.5 + 0.5;
  float n2 = snoise(vec3(uv * 3.5 + 7.0, t * 0.9)) * 0.5 + 0.5;
  float n3 = snoise(vec3(uv * 1.5 - 3.0, t * 0.4 + 10.0)) * 0.5 + 0.5;

  vec2 distort = vec2(
    snoise(vec3(uv * 2.0 + 5.0, t * 0.7)),
    snoise(vec3(uv * 2.0 + 15.0, t * 0.7))
  ) * u_amplitude * 2.0;
  float n4 = snoise(vec3((uv + distort) * 3.0, t * 0.5)) * 0.5 + 0.5;

  vec3 col = mix(u_color0, u_color1, n1);
  col = mix(col, u_color2, n2 * 0.5);
  col = mix(col, u_color1 * 1.25, n4 * 0.4);

  float vein = pow(n3, 3.0) * u_amplitude * 5.5;
  col += vein * mix(u_color1, vec3(1.0), 0.3);

  float centerDist = dist / radius;
  col *= (1.0 - centerDist * centerDist * 0.4);
  col += pow(centerDist, 4.0) * 0.55 * mix(u_color0, vec3(1.0), 0.5);

  vec2 lightPos = vec2(-0.15, -0.18);
  float specDist = length(uv - lightPos);
  col += exp(-specDist * specDist * 30.0) * 0.7 * vec3(1.0);

  float pulseFactor = 1.0 + u_pulse * sin(u_time * 3.5) * 0.35;
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(lum), col, u_saturation) * u_brightness * pulseFactor;

  fragColor = vec4(col, circle);
}`;

function createShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function initWebGL(canvas: HTMLCanvasElement) {
  try {
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: false,
      antialias: true,
    });
    if (!gl) return null;

    const vs = createShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = createShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return null;

    const program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'a_position');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    return {
      gl,
      uniforms: {
        u_time: gl.getUniformLocation(program, 'u_time'),
        u_speed: gl.getUniformLocation(program, 'u_speed'),
        u_amplitude: gl.getUniformLocation(program, 'u_amplitude'),
        u_glow: gl.getUniformLocation(program, 'u_glow'),
        u_brightness: gl.getUniformLocation(program, 'u_brightness'),
        u_pulse: gl.getUniformLocation(program, 'u_pulse'),
        u_saturation: gl.getUniformLocation(program, 'u_saturation'),
        u_color0: gl.getUniformLocation(program, 'u_color0'),
        u_color1: gl.getUniformLocation(program, 'u_color1'),
        u_color2: gl.getUniformLocation(program, 'u_color2'),
      },
    };
  } catch {
    return null;
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function subscribeReducedMotion(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
  mql.addEventListener?.('change', onStoreChange);
  return () => mql.removeEventListener?.('change', onStoreChange);
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * State-driven interactive VoiceOrb (adapted from 21st.dev 51640, MIT).
 * Renders smooth WebGL2 / 2D Canvas visuals in Cobalt or Emerald tokens, and falls back
 * gracefully to a calm CSS ring under `prefers-reduced-motion` or headless/jsdom environments.
 */
export const VoiceOrb = React.memo(function VoiceOrb({
  state = 'idle',
  level = 0,
  size = 64,
  palette = 'cobalt',
  className,
  label,
}: VoiceOrbProps) {
  const reducedMotion = React.useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    () => false,
  );
  const [canvasUnavailable, setCanvasUnavailable] = React.useState(false);

  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const levelRef = React.useRef(0);
  levelRef.current = Math.max(0, Math.min(1, level));

  const currentParams = React.useRef<OrbParams>({ ...STATE_PARAMS[state] });
  const targetParams = React.useRef<OrbParams>({ ...STATE_PARAMS[state] });
  React.useEffect(() => {
    targetParams.current = { ...STATE_PARAMS[state] };
  }, [state]);

  React.useEffect(() => {
    if (reducedMotion) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const webgl = initWebGL(canvas);
    const ctx2d = !webgl ? (() => {
      try {
        return canvas.getContext('2d');
      } catch {
        return null;
      }
    })() : null;

    if (!webgl && !ctx2d) {
      setCanvasUnavailable(true);
      return;
    }

    setCanvasUnavailable(false);
    let raf = 0;
    const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const colors = PALETTE_COLORS[palette];

    const renderFrame = () => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const elapsed = (now - startTime) / 1000;
      const p = currentParams.current;
      const tp = targetParams.current;
      const blend = 0.06;
      p.speed = lerp(p.speed, tp.speed, blend);
      p.amplitude = lerp(p.amplitude, tp.amplitude, blend);
      p.glow = lerp(p.glow, tp.glow, blend);
      p.brightness = lerp(p.brightness, tp.brightness, blend);
      p.pulse = lerp(p.pulse, tp.pulse, blend);
      p.saturation = lerp(p.saturation, tp.saturation, blend);

      const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
      const targetPx = Math.max(16, Math.round(size * dpr));
      if (canvas.width !== targetPx || canvas.height !== targetPx) {
        canvas.width = targetPx;
        canvas.height = targetPx;
      }

      const vol = levelRef.current;

      if (webgl) {
        const { gl, uniforms } = webgl;
        gl.viewport(0, 0, targetPx, targetPx);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(uniforms.u_time, elapsed);
        gl.uniform1f(uniforms.u_speed, p.speed + vol * 0.45);
        gl.uniform1f(uniforms.u_amplitude, p.amplitude + vol * 0.14);
        gl.uniform1f(uniforms.u_glow, p.glow + vol * 0.25);
        gl.uniform1f(uniforms.u_brightness, p.brightness);
        gl.uniform1f(uniforms.u_pulse, p.pulse);
        gl.uniform1f(uniforms.u_saturation, p.saturation);
        gl.uniform3fv(uniforms.u_color0, colors[0]);
        gl.uniform3fv(uniforms.u_color1, colors[1]);
        gl.uniform3fv(uniforms.u_color2, colors[2]);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else if (ctx2d) {
        ctx2d.clearRect(0, 0, targetPx, targetPx);
        const cx = targetPx / 2;
        const cy = targetPx / 2;
        const baseR = targetPx * 0.36;
        const wobble = Math.sin(elapsed * (2 + p.speed * 2)) * targetPx * (0.02 + vol * 0.05);
        const r = Math.max(4, baseR + wobble);
        const [c0, c1] = colors;
        const toRgba = (c: number[], a: number) =>
          `rgba(${Math.round(c[0] * 255)}, ${Math.round(c[1] * 255)}, ${Math.round(c[2] * 255)}, ${a})`;
        const grad = ctx2d.createRadialGradient(cx - r * 0.25, cy - r * 0.25, r * 0.1, cx, cy, r);
        grad.addColorStop(0, toRgba(c1, 0.95));
        grad.addColorStop(0.7, toRgba(c0, 0.9));
        grad.addColorStop(1, toRgba(c0, 0.12));
        ctx2d.fillStyle = grad;
        ctx2d.beginPath();
        ctx2d.arc(cx, cy, r, 0, Math.PI * 2);
        ctx2d.fill();
      }

      raf = requestAnimationFrame(renderFrame);
    };

    if (typeof requestAnimationFrame === 'function') {
      raf = requestAnimationFrame(renderFrame);
    }

    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf);
      }
      if (webgl) {
        try {
          webgl.gl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch {
          // Ignore WebGL cleanup errors
        }
      }
    };
  }, [palette, reducedMotion, size]);

  const showCssFallback = reducedMotion || canvasUnavailable;
  const ringColor = palette === 'emerald' ? 'var(--c-success)' : 'var(--c-primary)';
  const scaleFactor = state === 'muted' ? 0.92 : 1 + Math.min(0.14, level * 0.14);

  return (
    <span
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-state={state}
      data-palette={palette}
      data-orb-fallback={showCssFallback ? 'css' : 'canvas'}
      style={{ width: size, height: size }}
      className={cn('relative inline-flex shrink-0 items-center justify-center', className)}
    >
      {showCssFallback ? (
        <span
          className="block rounded-full border-2 transition-transform duration-150"
          style={{
            width: Math.round(size * 0.78),
            height: Math.round(size * 0.78),
            borderColor: ringColor,
            opacity: state === 'muted' ? 0.45 : state === 'idle' ? 0.7 : 1,
            background: `radial-gradient(circle at 35% 30%, color-mix(in oklch, ${ringColor} 38%, white), color-mix(in oklch, ${ringColor} 78%, transparent))`,
            transform: reducedMotion ? undefined : `scale(${scaleFactor})`,
          }}
        />
      ) : (
        <canvas
          ref={canvasRef}
          className="block h-full w-full"
          data-state={state}
        />
      )}
    </span>
  );
});
