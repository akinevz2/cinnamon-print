#version 300 es
precision highp float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_seed;
uniform sampler2D u_image;
out vec4 outColor;

// Clippy, background removed: #FFFFFF pixels are made transparent, but only
// when they are BACKGROUND — i.e. at least one of the four cardinal rays
// (up, down, left, right) from the pixel reaches the image edge without
// crossing a non-keyable pixel. A white pixel boxed in on all four sides
// (the eyes) is kept.
//
// Bench directives (see scripts/frag-scan.js):
//! texture u_image /resources/Clippy.png   // the image, bound to u_image
//! canvas image                            // render at the image's own size
//! alpha                                   // transparent context: the alpha
                                           // written below survives the drag-out

// Key tolerance in 0..255 levels: floor(u_seed) levels, capped at 8. The
// bench's default seed is 0..100 (stable per shader name), so cap it or a
// high default seed keys out the whole image; raise KEY_TOL to eat
// anti-aliased near-white fringe as well. (The bounds check below keeps
// enclosed whites, so a wider tolerance no longer eats the eyes.)
const float KEY_TOL = 0.0;
const float KEY_TOL_MAX = 8.0;

void main() {
  // Convention: top-down pixel coordinates, 1 unit = 1 source pixel.
  // gl_FragCoord.y grows bottom-up (see SHADER-NOTES.md), so flip it.
  ivec2 px = ivec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y);
  vec4 src = texelFetch(u_image, px, 0);

  // A pixel is "keyable" when every channel is within tolerance of 255.
  float tol = min(KEY_TOL + floor(u_seed), KEY_TOL_MAX) / 255.0;
  bool white = all(greaterThanEqual(src.rgb, vec3(1.0 - tol)));

  // Rays travel through fully transparent pixels (the existing background —
  // its colour is not pure white) and opaque near-white pixels.
  // Only opaque white pixels are keyed; the source's own transparency and
  // its faint anti-aliased rim are kept as-is.
  bool key = false;
  if (white && src.a >= 0.5) {
    ivec2 size = ivec2(u_resolution);
    for (int dir = 0; dir < 4 && !key; dir++) {
      ivec2 step = dir == 0 ? ivec2(1, 0)
                : dir == 1 ? ivec2(-1, 0)
                : dir == 2 ? ivec2(0, 1)
                : ivec2(0, -1);
      // Walk until the edge (key this pixel) or a blocker (try next direction).
      for (ivec2 p = px + step; ; p += step) {
        if (p.x < 0 || p.y < 0 || p.x >= size.x || p.y >= size.y) { key = true; break; }
        // Passable: fully transparent, OR opaque near-white. Semi-transparent
        // pixels (the anti-aliased rim) BLOCK: with a tolerance > 0 the rim
        // around the left eye is near-white, and letting it pass gave the eye
        // white a cardinal escape route to the edge.
        vec4 q = texelFetch(u_image, p, 0);
        bool pass = q.a < 0.5 / 255.0
                 || (q.a >= 0.5 && all(greaterThanEqual(q.rgb, vec3(1.0 - tol))));
        if (!pass) break;
      }
    }
  }

  outColor = vec4(src.rgb, key ? 0.0 : src.a);
}
