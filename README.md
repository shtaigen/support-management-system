# Support Management System

A support ticket system. Customers open tickets and chat with support agents; agents work a shared queue, reply, close and reopen tickets, and assign them to each other.

A rewrite of my earlier Node.js/Express version on a Java/Angular stack, built step by step with Claude Code. Every decision is recorded in `docs/`.

## Features

Customer (`/client`):
- Open a ticket with a subject, a category, an optional reference number and the first message.
- See their own tickets and a ticket's conversation; reply to it. New messages appear without a reload (polling every 4 seconds while the conversation is open and visible).

Agent (`/staff`):
- A queue of all tickets with status and assignee filters; a customer's page with that customer's tickets.
- A ticket's conversation with replies; the first reply assigns an unassigned ticket to the agent.
- Close and reopen a ticket, assign it to any agent (or to oneself). Changes use optimistic locking: if another agent changed the ticket first, the action is refused (409), the change is shown, and nothing is retried automatically.

Both zones: JWT login, role-based access (a customer sees only their own tickets), errors as RFC 9457 Problem Details.

## Tech stack

- **Backend:** Java 21, Spring Boot 4, Spring Security (OAuth2 resource server, JWT), Spring Data JPA, PostgreSQL 18, Flyway, springdoc-openapi
- **Frontend:** Angular 22 (standalone components, signals, zoneless), Angular Material, Vitest
- **Infrastructure:** Docker Compose (PostgreSQL), GitHub Actions (one workflow per module)

## Run it locally

Requirements: JDK 21, Node 24, Docker.

1. Database:
   ```bash
   cp .env.example .env
   docker compose up -d
   ```
2. Backend with the `demo` profile (it creates the demo accounts and sets a development JWT key), from `backend/`:
   ```bash
   ./mvnw spring-boot:run -Dspring-boot.run.profiles=demo
   ```
   The API runs on `http://localhost:8080`; Swagger UI is at `http://localhost:8080/swagger-ui.html`.
3. Frontend, from `frontend/`:
   ```bash
   npm ci
   npx ng serve
   ```
   Open `http://localhost:4200`. The dev server proxies `/api` to the backend, so the app and the API share one origin.

Demo accounts, all with the password `demo1234`:

| Email | Name | Role |
|---|---|---|
| agent1@example.com | Alice Agent | Agent |
| agent2@example.com | Bob Agent | Agent |
| customer1@example.com | Carol Customer | Customer |
| customer2@example.com | Dave Customer | Customer |

A fresh database has accounts only. Log in as a customer to open a ticket, then as an agent to answer it. Two browser windows side by side show the polling in both directions.

## Tests

```bash
cd backend && ./mvnw verify          # against a real PostgreSQL (start it first)
cd frontend && npx ng test --watch=false
```

Backend tests run against PostgreSQL, not an in-memory database. Frontend tests use Vitest with `HttpTestingController`. Key tests are checked with deliberate mutations: each one must make a test fail on the effect it is meant to catch (see the "Result of step" sections in `docs/decisions.md`).

## Repository structure

```
backend/    Spring Boot application (CLAUDE.md: module rules)
frontend/   Angular application (CLAUDE.md: module rules)
docs/       requirements.md, decisions.md (ADRs), ai-notes.md
```

## Documentation

- `docs/requirements.md`: functional requirements (FR-01..FR-13), business rules, status transitions.
- `docs/decisions.md`: architecture decisions (ADR-001..ADR-016), with the tests, mutations, build sizes and manual checks of each step.
- `docs/ai-notes.md`: how Claude Code is used here, with concrete cases.

## Working with AI

Claude Code works in plan mode first; I review and correct the plan before any file changes, approve edits, read every diff, and commit myself. Rules for the agent live in the `CLAUDE.md` files and `.claude/settings.json`. Concrete cases, including the mistakes, are in `docs/ai-notes.md`.
