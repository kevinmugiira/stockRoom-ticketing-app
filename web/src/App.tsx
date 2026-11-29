import { useEffect, useState } from 'react';

export default function App() {
  const [health, setHealth] = useState<string>('Checking API connection...');

  useEffect(() => {
    fetch('http://localhost:4000/api/health')
      .then((res) => res.json())
      .then((data) => setHealth(JSON.stringify(data, null, 2)))
      .catch((err) => setHealth(`Error: ${err.message}`));
  }, []);

  return (
    <div style={{ padding: '2rem', fontFamily: 'system-ui, sans-serif' }}>
      <h1>Team App (Node 22 + React 18 + Prisma + Redis + Socket.IO)</h1>
      <pre style={{ background: '#f4f4f4', padding: '1rem', borderRadius: '6px' }}>
        {health}
      </pre>
    </div>
  );
}
