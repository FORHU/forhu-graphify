import express from "express";
import helmet from "helmet";
import { JSON_BODY_LIMIT } from "./config";
import errorHandler from "./middleware/error-handler.middleware";
import router from "./routes";

// No CORS and no per-IP rate limit, on purpose: no browser ever calls graphify, and its only caller,
// ilovelawyer-api, would be throttled by a per-IP limit since all its calls come from one address.
// No database connection here either: server.ts connects at startup, so tests can import the app.
const app = express();

app.disable("x-powered-by");
app.use(helmet());
app.use(express.json({ limit: JSON_BODY_LIMIT }));

app.use(router);

app.use((_req, res) => {
  res.status(404).json({ message: "Not found" });
});

app.use(errorHandler);

export default app;
