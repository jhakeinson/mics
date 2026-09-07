import { config } from "dotenv";

// Later files win. .env.test holds committed non-secret overrides;
// .env.test.local holds the connection strings and is gitignored.
config({ path: ".env", quiet: true });
config({ path: ".env.test", override: true, quiet: true });
config({ path: ".env.test.local", override: true, quiet: true });
