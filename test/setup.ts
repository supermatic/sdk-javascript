import { env } from "node:process";

delete env.SUPERMATIC_API_KEY;
delete env.SUPERMATIC_PROJECT_ID;
delete env.SUPERMATIC_WEBSOCKET_BASE_URL;
