
import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';

const API_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000';

interface LoginResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  actor: {
    userId: string;
    tenantId: string;
    role: string;
    siteIds: string[];
  };
}

interface StockResponse {
  productId: string;
  sites: Array<{
    siteId: string;
    onHand: number;
  }>;
  inTransit: Array<{
    transferId: string;
    fromSiteId: string;
    toSiteId: string;
    quantity: number;
  }>;
}

export default function App() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [tenantCode, setTenantCode] = useState('KASHVI');

  const [token, setToken] = useState<string | null>(null);
  const [actor, setActor] = useState<LoginResponse['actor'] | null>(null);

  const [productId, setProductId] = useState('');
  const [stock, setStock] = useState<StockResponse | null>(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [socketStatus, setSocketStatus] = useState('Disconnected');
  const [refreshVersion, setRefreshVersion] = useState(0);

  // Authenticate the user.
  async function handleLogin(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError('');

    try {
      const response = await fetch(`${API_URL}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, tenantCode }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || 'Login failed.');
      }

      const result = data as LoginResponse;

      setToken(result.accessToken);
      setActor(result.actor);
      setPassword('');
      setStock(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed.');
    } finally {
      setLoading(false);
    }
  }

  // Fetch the authoritative stock balance from PostgreSQL through the API.
  useEffect(() => {
    if (!token || !productId.trim()) {
      setStock(null);
      return;
    }

    const controller = new AbortController();

    async function fetchStock() {
      setLoading(true);
      setError('');

      try {
        const response = await fetch(
          `${API_URL}/api/v1/stock?productId=${encodeURIComponent(productId.trim())}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
            },
            signal: controller.signal,
          },
        );

        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.message || 'Could not retrieve stock.');
        }

        setStock(data as StockResponse);
      } catch (err) {
        if (err instanceof Error && err.name !== 'AbortError') {
          setError(err.message);
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    fetchStock();

    return () => controller.abort();
  }, [token, productId, refreshVersion]);

  // Establish an authenticated Socket.IO connection.
  useEffect(() => {
    if (!token) return;

    const socket = io(API_URL, {
      auth: { token },
    });

    socket.on('connect', () => {
      setSocketStatus('Connected');
    });

    socket.on('disconnect', () => {
      setSocketStatus('Disconnected');
    });

    socket.on('connect_error', () => {
      setSocketStatus('Connection failed');
    });

    // Any stock event for this authenticated tenant triggers
    // a fresh API read. The event payload is not used as stock data.
    socket.on('stock:changed', () => {
      setRefreshVersion((version) => version + 1);
    });

    return () => {
      socket.disconnect();
      setSocketStatus('Disconnected');
    };
  }, [token]);

  function handleLogout() {
    setToken(null);
    setActor(null);
    setStock(null);
    setProductId('');
    setError('');
    setSocketStatus('Disconnected');
  }

  const totalOnHand =
    stock?.sites.reduce((total, site) => total + site.onHand, 0) ?? 0;

  return (
    <main className="app">
      <header className="header">
        <div>
          <p className="eyebrow">STOCKROOM</p>
          <h1>Inventory Dashboard</h1>
          <p className="subtitle">
            Real-time stock visibility across your sites.
          </p>
        </div>

        {token && (
          <button className="secondary-button" onClick={handleLogout}>
            Sign out
          </button>
        )}
      </header>

      {error && <div className="error-message">{error}</div>}

      {!token ? (
        <section className="panel login-panel">
          <h2>Sign in</h2>
          <p className="muted">Access your inventory workspace.</p>

          <form onSubmit={handleLogin}>
            <label htmlFor="email">Email</label>
            <input
              id="email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="Enter your email"
              required
            />

            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="Enter your password"
              required
            />

            <label htmlFor="tenant">Tenant code</label>
            <input
              id="tenant"
              value={tenantCode}
              onChange={(event) => setTenantCode(event.target.value)}
              required
            />

            <button className="primary-button" disabled={loading}>
              {loading ? 'Signing in...' : 'Sign in'}
            </button>
          </form>
        </section>
      ) : (
        <>
          <section className="account-bar">
            <div>
              <span className="muted">Signed in as</span>
              <strong>{actor?.role}</strong>
            </div>

            <div>
              <span className="muted">Tenant</span>
              <strong>{actor?.tenantId}</strong>
            </div>

            <div>
              <span className="muted">Live connection</span>
              <strong
                className={
                  socketStatus === 'Connected' ? 'connected' : 'disconnected'
                }
              >
                {socketStatus}
              </strong>
            </div>
          </section>

          <section className="panel">
            <h2>Stock lookup</h2>
            <p className="muted">
              Enter a product ID to retrieve its current stock.
            </p>

            <form
              className="lookup-form"
              onSubmit={(event) => {
                event.preventDefault();
                setRefreshVersion((version) => version + 1);
              }}
            >
              <input
                type="text"
                value={productId}
                onChange={(event) => setProductId(event.target.value)}
                placeholder="Enter product ID"
                required
              />
              <button className="primary-button" disabled={loading}>
                {loading ? 'Loading...' : 'View stock'}
              </button>
            </form>
          </section>

          {stock && (
            <>
              <section className="summary-grid">
                <div className="panel summary-card">
                  <span className="muted">Total on hand</span>
                  <strong>{totalOnHand}</strong>
                  <span className="muted">Pieces across all sites</span>
                </div>

                <div className="panel summary-card">
                  <span className="muted">Sites holding stock</span>
                  <strong>{stock.sites.length}</strong>
                </div>

                <div className="panel summary-card">
                  <span className="muted">In-transit transfers</span>
                  <strong>{stock.inTransit.length}</strong>
                </div>
              </section>

              <section className="panel">
                <div className="section-heading">
                  <h2>Stock by site</h2>
                  <span className="live-indicator">
                    <span /> Live updates enabled
                  </span>
                </div>

                <table>
                  <thead>
                    <tr>
                      <th>Site ID</th>
                      <th>On hand (pieces)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stock.sites.map((site) => (
                      <tr key={site.siteId}>
                        <td>{site.siteId}</td>
                        <td>{site.onHand}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              <section className="panel">
                <h2>In transit</h2>

                {stock.inTransit.length === 0 ? (
                  <p className="muted">No stock currently in transit.</p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Transfer</th>
                        <th>From site</th>
                        <th>To site</th>
                        <th>Quantity</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stock.inTransit.map((transfer) => (
                        <tr key={transfer.transferId}>
                          <td>{transfer.transferId}</td>
                          <td>{transfer.fromSiteId}</td>
                          <td>{transfer.toSiteId}</td>
                          <td>{transfer.quantity}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            </>
          )}
        </>
      )}
    </main>
  );
}
