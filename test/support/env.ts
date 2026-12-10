// Loaded by .mocharc.json before any spec, so config.ts reads these values. No test opens a
// database or Redis connection: the app connects only from server.ts.
process.env.NODE_ENV = "test";
process.env.GRAPHIFY_API_KEY = "test-service-key";
process.env.GRAPHIFY_CALLBACK_SECRET = "test-callback-secret";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test:test@localhost:5999/graphify_test";
// Turns entity extraction on in tests. Every spec that reaches the LLM stubs Llm.structured; nothing calls OpenAI.
process.env.OPENAI_API_KEY = "test-openai-key";
