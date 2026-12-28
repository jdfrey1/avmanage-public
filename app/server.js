const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const path = require('path');
const pool = require('./db');
const requireAuth = require('./middleware/requireAuth');
const authRouter = require('./routes/auth');
const flightsRouter = require('./routes/flights');
const scheduleRouter = require('./routes/schedule');
const ledgerRouter       = require('./routes/ledger');
const squawksRouter      = require('./routes/squawks');
const todosRouter         = require('./routes/todos');
const maintenanceRouter  = require('./routes/maintenance');
const calendarRouter     = require('./routes/calendar');
const partnershipRouter  = require('./routes/partnership');
const currencyRouter     = require('./routes/currency');
const exportRouter       = require('./routes/export');
const backupRouter       = require('./routes/backup');
const logbookRouter      = require('./routes/logbook');
const documentsRouter    = require('./routes/documents');
const reportsRouter      = require('./routes/reports');
const flightawareRouter  = require('./routes/flightaware');
const flystoRouter       = require('./routes/flysto');
const invoicesRouter     = require('./routes/invoices');
const setupRouter        = require('./routes/setup');
const { migrate }        = require('./migrate');
const googleAuth         = require('./services/googleAuth');
const { findBrandingMark, brandingIcon } = require('./services/branding');
const { initCron }       = require('./services/backupCron');
const { initCron: initReportCron } = require('./services/reportCron');
const { initCron: initLeaseBilling } = require('./services/leaseBilling');
const { initCron: initFlightAware } = require('./services/flightaware');
const { initCron: initForeflightEmail } = require('./services/foreflightEmail');
const { initCron: initNotifications } = require('./services/notifications');

const app = express();
const port = process.env.PORT || 3022;

app.set('trust proxy', 1);
app.use(express.json());

app.use(session({
  store: new pgSession({ pool, tableName: 'session' }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE === 'true',
    // 'lax' (not 'strict') so the session cookie survives a top-level cross-site redirect —
    // needed for the Google Calendar OAuth callback (accounts.google.com → our domain).
    // Lax still blocks cookies on cross-site subrequests/POSTs, so CSRF protection holds.
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  },
}));

app.use('/api/setup', setupRouter);
app.use('/api/auth', authRouter);
app.use('/api/flights', flightsRouter);
app.use('/api/schedule', scheduleRouter);
app.use('/api/ledger',       ledgerRouter);
app.use('/api/squawks',      squawksRouter);
app.use('/api/todos',         todosRouter);
app.use('/api/annual',        require('./routes/annual'));
app.use('/api/fuel',          require('./routes/fuel'));
app.use('/api/maintenance',  maintenanceRouter);
app.use('/api/calendar',     calendarRouter);
app.use('/api/partnership',  partnershipRouter);
app.use('/api/currency',     currencyRouter);
app.use('/api/export',       exportRouter);
app.use('/api/backup',       backupRouter);
app.use('/api/logbook',      logbookRouter);
app.use('/api/documents',    documentsRouter);
app.use('/api/reports',      reportsRouter);
app.use('/api/flightaware',  flightawareRouter);
app.use('/api/flysto',       flystoRouter);
app.use('/api/switcheon',    require('./routes/switcheon'));
app.use('/api/heater',       require('./routes/heater'));
app.use('/api/garmin',       require('./routes/garmin'));
app.use('/api/invoices',     invoicesRouter);
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/oil-analysis', require('./routes/oilAnalysis'));

app.get('/api/config', requireAuth, (req, res) => {
  res.json({ ocrEnabled: !!process.env.ANTHROPIC_API_KEY });
});

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected' });
  } catch (err) {
    res.status(503).json({ status: 'error', database: 'unreachable', error: err.message });
  }
});

// Serve the built React PWA
const publicDir = path.join(__dirname, 'public');

// The aircraft image on the sign-in screen and dashboard: the one uploaded in Settings if
// there is one, otherwise the generic avManage mark.
app.get('/branding/mark', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  const custom = findBrandingMark();
  res.sendFile(custom || path.join(publicDir, 'avmanage-mark.svg'));
});
// App icons (home screen, browser tab): made from the uploaded image when there is one,
// otherwise the generic files in public/.
const ICON_FILES = { '/apple-touch-icon.png': 180, '/icon-192.png': 192, '/icon-512.png': 512, '/favicon-32.png': 32 };
app.get(Object.keys(ICON_FILES), (req, res) => {
  res.set('Cache-Control', 'no-cache');
  const custom = brandingIcon(ICON_FILES[req.path]);
  res.sendFile(custom || path.join(publicDir, req.path.slice(1)));
});
app.use(express.static(publicDir));

// SPA fallback — let React Router handle non-API routes
app.get('*', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Bring the database schema up to date before taking requests or starting background jobs.
migrate()
  .then(() => googleAuth.syncConfigFromEnv())
  .then(() => {
    app.listen(port, () => {
      console.log(`avManage listening on port ${port}`);
      initCron();
      initReportCron();
      initLeaseBilling();
      initFlightAware();
      require('./services/flysto').start();
      require('./services/switcheon').start().catch(err => console.error('[switcheon] start failed:', err.message));
      require('./services/heaterPlans').start();
      initForeflightEmail();
      initNotifications();
      require('./services/engineAnalysis').reparseStale().catch(err => console.error('[garmin] re-parse failed:', err.message));
    });
  })
  .catch(err => {
    console.error('[migrate]', err.message);
    process.exit(1);
  });
