# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the Oxlint configuration

If you are developing a production application, we recommend enabling type-aware lint rules by installing `tsrs` and editing `.oxlintrc.json`:

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["react", "typescript", "oxc"],
  "options": {
    "typeAware": true
  },
  "rules": {
    "react/rules-of-hooks": "error",
    "react/only-export-components": ["warn", { "allowConstantExport": true }]
  }
}
```
## Test account credentials for testing

Use the following test account to access the staging application:

- **Email:** testacc@gmail.com
- **Tenant code:** KASHVI
- **Password:** Kashvitest@000

**Staging application:** https://stockroom-web-9kue.onrender.com


## Running tests and verifying the application

Run the following commands from the repository root using PowerShell.

### 1. API automated tests

These tests verify API behaviour, authentication, stock ledger rules, purchase receiving, idempotency, and other backend functionality.

```powershell
cd api
npm.cmd test
```

### 2. PostgreSQL integration tests

These tests verify database-backed behaviour, including stock calculations, concurrent stock movements, and receipt processing.

**Prerequisites:**
- PostgreSQL must be running.
- The API `DATABASE_URL` must point to a dedicated local test database.
- Do not run this test suite against production or staging.

Run:

```powershell
cd api

$env:STOCK_LEDGER_TEST_ALLOW_ISOLATED_SCHEMA = "1"

npm.cmd run test:integration

if ($LASTEXITCODE -ne 0) {
    throw "PostgreSQL integration tests failed."
}

Remove-Item Env:STOCK_LEDGER_TEST_ALLOW_ISOLATED_SCHEMA
```

### 3. API production build

This checks that the backend TypeScript code compiles successfully.

```powershell
cd api
npm.cmd run build
```

### 4. Frontend production build

This checks that the React and TypeScript frontend builds successfully.

```powershell
cd web
npm.cmd run build
```

### 5. Verify the deployed API

Check that the staging API health endpoint responds successfully:

```powershell
Invoke-RestMethod `
    -Uri "https://stockroom-api-cbqq.onrender.com/api/health" `
    -Method Get
```

A successful response confirms that the deployed API health endpoint is reachable.

### 6. Verify the staging application manually

1. Open the [StockRoom staging application](https://stockroom-web-9kue.onrender.com).
2. Sign in using the test account credentials provided for the reviewer.
3. Search for an available product.
4. View its inventory balance.
5. Open the application in two browser tabs.
6. Submit a valid stock receipt through the documented receiving API.
7. Confirm that both dashboard sessions reflect the updated stock without a manual refresh.

### 7. Run the complete local verification sequence

From the repository root:

```powershell
# API automated tests
Set-Location .\api
npm.cmd test

if ($LASTEXITCODE -ne 0) {
    throw "API tests failed."
}

# API production build
npm.cmd run build

if ($LASTEXITCODE -ne 0) {
    throw "API build failed."
}

# Frontend production build
Set-Location ..\web
npm.cmd run build

if ($LASTEXITCODE -ne 0) {
    throw "Frontend build failed."
}

Set-Location ..
Write-Host "All standard tests and production builds completed successfully."
```

**Note:** The frontend currently has a production build verification command but no separate frontend automated test command configured. The PostgreSQL integration suite is a separate, opt-in verification step.




See the [Oxlint rules documentation](https://oxc.rs/docs/guide/usage/linter/rules) for the full list of rules and categories.
