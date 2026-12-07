require('dotenv').config();
const express = require('express');
const cors = require('cors');

const authRoutes = require('./routes/auth');
const employeeRoutes = require('./routes/employee');
const adminRoutes = require('./routes/admin');
const attendanceRoutes = require('./routes/attendance');

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '12mb' }));

// Health must answer even when nothing is configured — reporting *that* is its
// entire job. It used to sit below the bootstrap middleware, so a missing
// DATABASE_URL made the one endpoint you'd use to diagnose a missing
// DATABASE_URL return 500.
app.get('/api/health', (req, res) => res.json({
  ok: true, database: 'postgresql',
  databaseConfigured: !!process.env.DATABASE_URL,
  jwtConfigured: !!process.env.JWT_SECRET
}));

const path = require('path');
const fs = require('fs');
const db = require('./database/init');
app.use(async (req, res, next) => {
  try { await db.ensureDatabase(); next(); }
  catch (err) { console.error('[IEMS API] database bootstrap failed', err); next(err); }
});

app.use('/api/auth', authRoutes);
app.use('/api/employee', employeeRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/attendance', attendanceRoutes);

// An unknown /api path used to fall through to the platform's HTML 404 page.
// Every frontend api() helper does `await res.json()`, so that surfaced as a
// confusing "Unexpected token '<'" instead of a readable message.
app.use('/api', (req, res) => {
  res.status(404).json({ error: `المسار غير موجود: ${req.method} ${req.originalUrl}` });
});

// Serve built React frontend in single-process mode
const frontendDistDir = path.join(__dirname, '..', 'frontend', 'dist');
if (fs.existsSync(frontendDistDir)) {
  app.use(express.static(frontendDistDir));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) {
      return res.sendFile(path.join(frontendDistDir, 'index.html'));
    }
    return next();
  });
}

// Keep API failures JSON so the frontend never tries to parse an HTML/plain-text
// 500 page as JSON. Error middleware must be registered LAST — previously it sat
// above the health route, so anything thrown there escaped it.
app.use((err, req, res, next) => {
  console.error('[IEMS API]', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'حدث خطأ في الخادم. راجع سجلات الخادم لمزيد من التفاصيل.' });
});

module.exports = app;

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => console.log(`[IEMS] listening on http://0.0.0.0:${port}`));
}
