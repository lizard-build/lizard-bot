// True where WebGL runs on the CPU (SwiftShader, llvmpipe): no GPU, or its driver is blocked. Every
// frame then blocks the page for a tenth of a second or more, so callers show a picture instead.
export const softwareRenderer = gl => {
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
    return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
  } catch {
    return false;
  }
};
