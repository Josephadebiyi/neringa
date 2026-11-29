import { runMonitoredJob, retrySafeOperation } from '../services/operationalJobs.js';
import cron from 'node-cron';
import { fetchAndCacheRates } from '../services/currencyConverter.js';

/**
 * Currency Cron Service
 * Fetches latest exchange rates every 10 minutes
 */
export const startCurrencyRateSync = () => {
  const sync = () => runMonitoredJob('currency-rate-sync', () => retrySafeOperation(() => fetchAndCacheRates()));
  void sync();
  cron.schedule('*/10 * * * *', sync);
};
