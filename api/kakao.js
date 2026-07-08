import app from "../server.js";

export default function handler(req, res) {
  if (req.method === "GET") {
    req.url = "/";
    return app(req, res);
  }

  req.url = "/kakao";
  return app(req, res);
}