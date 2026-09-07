import { config } from "dotenv";

// .env.test wins over .env so tests never touch the development database.
config({ path: ".env", quiet: true });
config({ path: ".env.test", override: true, quiet: true });
