const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
function json(res, data, status = 200) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store",
  });
  res.end(JSON.stringify(data));
}
const ok = (res, data = null) => json(res, { success: true, data });
async function bytes(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if ((size += part.length) > limit) throw fail(413, "请求过大");
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}
async function body(req, limit = 1024 * 1024) {
  const buffer = await bytes(req, limit);
  let data;
  try {
    data = JSON.parse(buffer.toString() || "{}");
  } catch {}
  if (!data || typeof data !== "object") throw fail(400, "请提交有效的 JSON");
  return data;
}
function handle(fn) {
  return (req, res) =>
    fn(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      const status = error.status || error.statusCode || 500;
      json(
        res,
        {
          success: false,
          code: error.status ? error.code : "PLATFORM_ERROR",
          error: status === 500 ? "平台服务异常" : error.message,
        },
        status,
      );
    });
}
module.exports = { fail, json, ok, body, bytes, handle };
