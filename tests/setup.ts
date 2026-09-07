import { config } from "dotenv";

// Later files win. .env.test is gitignored and holds the test credentials;
// copy it from .env.test.example. .env.test.local stays supported so CI can
// override the database with an ephemeral Neon branch.
config({ path: ".env", quiet: true });
config({ path: ".env.test", override: true, quiet: true });
config({ path: ".env.test.local", override: true, quiet: true });
