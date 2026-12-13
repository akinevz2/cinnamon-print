#version 300 es
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_seed;
uniform sampler2D u_image;
out vec4 outColor;

// lol.jpg, background removed: #FFFFFF pixels are made transparent, but only
// when they are BACKGROUND — i.e. at least one of the four cardinal rays
// (up, down, left, right) from the pixel reaches the image edge without
// crossing a non-keyable pixel. A white pixel boxed in on all four sides
// (the eyes, the teeth) is kept.
//
// Bench directives (see scripts/frag-scan.js):
//! texture u_image /resources/lol.jpg      // the image, bound to u_image
//! canvas image                            // render at the image's own size
//! alpha                                   // transparent context: the alpha
                                           // written below survives the drag-out

// Key tolerance in 0..255 levels: floor(u_seed) levels, capped at 24. The
// bench's default seed is 0..100 (stable per shader name), so the cap is
// what applies. JPEG noise leaves the background a few levels off pure
// white, so the cap is wider here than for a lossless source (the bounds
// check keeps the enclosed whites — eyes, teeth — safe).
const float KEY_TOL = 0.0;
const float KEY_TOL_MAX = 24.0;

// shared by keyed()/the fringe passes (set at the top of main)
float g_tol;
ivec2 g_size;
// Bounds check for any pixel: a white pixel is keyed when one of the four
// cardinal rays reaches the image edge through passable pixels.
bool keyed(ivec2 p, float tol) {
  vec4 s = texelFetch(u_image, p, 0);
  if (!(all(greaterThanEqual(s.rgb, vec3(1.0 - tol))) && s.a >= 0.5)) return false;
  ivec2 size = ivec2(u_resolution);
  for (int dir = 0; dir < 4; dir++) {
    ivec2 step = dir == 0 ? ivec2(1, 0)
              : dir == 1 ? ivec2(-1, 0)
              : dir == 2 ? ivec2(0, 1)
              : ivec2(0, -1);
    // Walk until the edge (keyed) or a blocker (try the next direction).
    bool clear = true;
    for (ivec2 q = p + step; ; q += step) {
      if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y) break;
      // Passable: fully transparent, OR opaque near-white. Semi-transparent
      // pixels (the anti-aliased rim) BLOCK: with a tolerance > 0 the rim
      // around an enclosed white region is near-white too, and letting it
      // pass gave the eye white a cardinal escape route to the edge.
      vec4 t = texelFetch(u_image, q, 0);
      bool pass = t.a < 0.5 / 255.0
               || (t.a >= 0.5 && all(greaterThanEqual(t.rgb, vec3(1.0 - tol))));
      if (!pass) { clear = false; break; }
    }
    if (clear) return true;
  }
  return false;
}

// ── FRINGE CLEANUP ─────────────────────────────────────────────────────
// A tolerance alone never finishes a JPEG: whatever the cut-off, a ring of
// slightly-less-white pixels stays around the character ("fuzz"). So after
// the key, LIGHT-to-partial pixels (every channel >= FRINGE_LIGHT —
// light enough to be a rim colour blended with white) that touch an
// already-removed pixel (8-neighbourhood) are FEATHERED: alpha fades with
// the distance from pure white, and the colour is un-blended from the
// white it was mixed with. Solid-colour pixels (an orange edge) are not
// light, so the fade never creeps past the anti-aliased rim into the
// character. Repeated FRINGE_PASSES times, each pass reaching one pixel
// further out.
const float FRINGE_LIGHT = 170.0;
const float FRINGE_FADE  = 60.0;  // min channel at 170..230 fades 1 -> 0

// s0: the keyed state. oob is "removed" (the image edge is background).
float s0(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= g_size.x || p.y >= g_size.y) return 0.0;
  return keyed(p, g_tol) ? 0.0 : 1.0;
}

#define FRINGE_PASS(NAME, PREV)                                                   \
float NAME(ivec2 p) {                                                             \
  if (p.x < 0 || p.y < 0 || p.x >= g_size.x || p.y >= g_size.y) return 0.0;       \
  float a = PREV(p);                                                              \
  if (a < 1.0) return a;                                                          \
  float m = min(min(texelFetch(u_image, p, 0).r, texelFetch(u_image, p, 0).g),    \
                texelFetch(u_image, p, 0).b) * 255.0;                             \
  if (m < FRINGE_LIGHT) return 1.0;                                               \
  for (int dy = -1; dy <= 1; dy++)                                                \
    for (int dx = -1; dx <= 1; dx++)                                              \
      if (PREV(p + ivec2(dx, dy)) < 0.5)                                          \
        return clamp((FRINGE_LIGHT + FRINGE_FADE - m) / FRINGE_FADE, 0.0, 1.0);   \
  return 1.0;                                                                     \
}
FRINGE_PASS(s1, s0)
FRINGE_PASS(s2, s1)
FRINGE_PASS(s3, s2)
FRINGE_PASS(s4, s3)
#undef FRINGE_PASS

void main() {
  // Convention: top-down pixel coordinates, 1 unit = 1 source pixel.
  // gl_FragCoord.y grows bottom-up (see SHADER-NOTES.md), so flip it.
  g_tol = min(KEY_TOL + floor(u_seed), KEY_TOL_MAX) / 255.0;
  g_size = ivec2(u_resolution);
  ivec2 px = ivec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y);
  vec4 src = texelFetch(u_image, px, 0);

  float a = s4(px);
  if (a < 1.0 && a > 0.0) {
    // un-blend from white: src = a * colour + (1 - a) * white
    src.rgb = clamp((src.rgb - (1.0 - a)) / a, 0.0, 1.0);
  }
  outColor = vec4(src.rgb, src.a * a);
}
