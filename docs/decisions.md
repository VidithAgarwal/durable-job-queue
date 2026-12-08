# Decisions

Every important choice in this project, **why** we made it, and what we gave up. These are the "why did you…?" answers for an interview.

Each entry follows the same shape:
- **Decision:** what we chose
- **Why:** the reasons
- **Alternatives:** what else we could have done
- **Trade-off:** what we gave up

Technical terms are explained the first time they appear and collected in the [Glossary](#glossary) at the end.

---

## D1. PostgreSQL stores the queue (not Redis)

*Day 1 · from PRD §6.1*

**Decision:** All jobs live in a normal PostgreSQL table.

**Why:**
- **Durable by default.** Postgres writes data to disk before saying "saved", so a crash or restart loses nothing. That's the whole point of this project.
- **Transactions.** Postgres can group several changes so they all happen or none happen. A *transaction* is like a bank transfer: money leaves one account and arrives in the other, never just one half.
- **`SKIP LOCKED`.** Postgres has a built-in way for many workers to each grab a *different* job safely. This is the hardest part of a queue, and the database solves it for us (Day 3).
- **One less system.** Most apps already have a Postgres database. Adding Redis just for the queue means another thing to run, monitor and back up.

**Alternatives:** Redis (what BullMQ uses), Kafka, Amazon SQS.

**Trade-off:** Redis keeps data in memory, so it's faster. It has higher **peak throughput**, meaning more jobs per second at full load. A Postgres queue typically handles hundreds to a few thousand jobs per second on one machine, which is plenty for most apps and for this project. If we ever needed much more, see the scaling notes in the PRD (§10).

---

## D2. TypeScript on Node.js

*Day 1*

**Decision:** Write everything in TypeScript, run it on Node.js.

**Why:**
- **TypeScript is JavaScript plus types.** Types are labels like "this is a number" and "this is a string". The *type checker* (`tsc`) catches many mistakes before the code ever runs. For example, passing text where a number is expected.
- It's the owner's strongest language, so the code is easy to read and review.
- Node.js handles many simultaneous network and database calls well, which is exactly what a queue does all day.

**Alternatives:** Go (faster, great for concurrency, but newer to the owner), Python.

**Trade-off:** Node runs JavaScript on one main thread. Heavy number-crunching inside a job handler would block other work. Queue *coordination* is mostly waiting on the database, so this doesn't matter here.

---

## D3. Fastify for the web API

*Day 1 · from PRD §6.6*

**Decision:** Use Fastify as the web framework. A *framework* is a library that handles the plumbing of receiving HTTP requests and sending responses, so we only write the logic.

**Why:**
- **Built-in input validation.** We describe what a valid request looks like (a *schema*), and Fastify rejects anything else automatically. This arrives on Day 2.
- **Good TypeScript support.**
- **`app.inject()`** lets tests send fake requests directly into the app without starting a real server or using the network. That makes tests fast and simple.

**Alternatives:** Express (the most popular, but older, with no built-in validation), Hono.

**Trade-off:** It's slightly less common than Express, so there are fewer tutorials. That's not a real problem for a project this size.

---

## D4. A small, hand-written migration runner

*Day 1*

**Decision:** Write our own ~70-line migration runner instead of using a library.

**What's a migration?** A numbered SQL file that creates or changes tables, for example `001_create_jobs.sql`. Migrations are applied **in order** and **each only once**, so every machine (your laptop, CI, a server) ends up with exactly the same tables. Think of them as save points for the database's *shape*.

**How ours works:**
1. Make sure a `schema_migrations` table exists. It's our record of which files have been applied.
2. Read the `.sql` files from `migrations/` and sort them by name (`001_…`, `002_…`).
3. For each file not yet recorded, run it **inside a transaction** together with "record that it ran". If the SQL fails halfway, *everything* is undone (**rolled back**), so we never end up half-migrated.
4. Hold an **advisory lock** for the whole run. That's a named "only one at a time" lock that Postgres keeps for us. If two copies of the app start at the same moment, the second waits instead of both applying the same file, which would be a **race condition**.

**Why hand-written:** it's small, and it shows two ideas that matter for the queue itself: transactions and locks. A library would hide them.

**Alternatives:** node-pg-migrate, Knex, Prisma Migrate, Drizzle.

**Trade-off:** there are no "down" migrations (undoing a change) and no fancy tooling. To undo something, you write a new forward migration. Many teams work this way on purpose.

---

## D5. Each test gets its own database schema

*Day 1*

**Decision:** Every database test creates a fresh, empty **schema** and deletes it afterwards. A *schema* is a separate folder of tables inside the same database.

**Why:**
- **Tests can't interfere with each other**, even when several run at the same time (Vitest runs test files in parallel).
- **Tests can't touch your local data** in the main schema.
- It needs only one Postgres. There's no need for a separate test database.

**How:** the test helper creates `test_<random id>` and connects with `search_path` set to it. *search_path* tells Postgres which schema plain table names like `jobs` refer to.

**Alternatives:** one shared test database wiped between tests (slow, and can't run in parallel), or wrapping each test in a transaction and rolling it back (doesn't work once workers use their own connections, which ours will).

**Trade-off:** creating and dropping a schema per test adds a few milliseconds. Not noticeable.

---

## D6. Postgres runs in Docker; host port 5433

*Day 1*

**Decision:** Local Postgres runs from `docker-compose.yml` on port **5433**.

**Why:**
- **Docker** runs software in an isolated box called a *container*, with one command, identical on every machine. There's no need to install Postgres on your Mac.
- **Port 5433 instead of the usual 5432**, so it doesn't clash with any Postgres already installed on your machine. (A *port* is a numbered door on a computer that a program listens on.)
- CI uses the same Postgres version (17), so "works on my machine" also means "works in CI".

---

## D7. Settings come from environment variables

*Day 1*

**Decision:** The database address and port are read from **environment variables**: settings given to a program from outside its code. Locally they come from a `.env` file, which is **never committed**. `.env.example` shows what's needed.

**Why:** the same code runs on a laptop, in CI and on a server, with different settings and without editing code. Passwords never end up on GitHub.

**Detail:** the app **fails immediately with a clear message** if a setting is missing or invalid, for example a `PORT` of `"abc"`. That's better than starting and breaking confusingly later.

---

## Glossary

| Term | Plain meaning |
|---|---|
| **Advisory lock** | A named lock Postgres holds for us so only one process does something at a time. |
| **CI (Continuous Integration)** | A robot (GitHub Actions) that runs lint, type checks and tests on every push. |
| **Container (Docker)** | An isolated box that runs a program the same way on any machine. |
| **Environment variable** | A setting passed to a program from outside its code. |
| **Framework** | A library that handles common plumbing (like HTTP) so you write only your logic. |
| **Migration** | A numbered SQL file that changes the database's tables, applied once, in order. |
| **Peak throughput** | The most work (e.g. jobs per second) a system can handle at full load. |
| **Port** | A numbered "door" on a computer that a program listens on (e.g. 3000, 5433). |
| **Race condition** | A bug where the result depends on which of two simultaneous actions happens first. |
| **Rollback** | Undoing every change in a transaction, as if it never happened. |
| **Schema (database)** | A named folder of tables inside a database. |
| **Schema (validation)** | A description of what valid input looks like. |
| **search_path** | The setting that tells Postgres which schema plain table names refer to. |
| **Transaction** | A group of database changes that all happen or none happen. |
| **Type checker** | A tool (`tsc`) that checks values are used consistently with their declared types. |
