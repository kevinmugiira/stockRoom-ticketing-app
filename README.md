# Project Setup

## Prerequisites
- Node.js 22
- Docker Desktop
- Git

## How to Run Locally

1. **Start PostgreSQL and Redis:**
   ```bash
   docker compose up -d postgres redis
   ```

2. **Start the API (`api/`):**
   ```bash
   cd api
   cp .env.example .env
   npm install
   npx prisma generate
   npm run dev
   ```

3. **Start the Web App (`web/`):**
   ```bash
   cd web
   npm install
   npm run dev
   ```

## Running Tests
```bash
cd api
npm test
```
