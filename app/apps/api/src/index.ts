import { installProcessHandlers, startServer } from "./server.js";

installProcessHandlers(await startServer());
