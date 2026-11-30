import api from '../api';

let ratesPromise, cachedRates, fetchedAt = 0;
async function getRates() {
    if (cachedRates && Date.now()-fetchedAt<10*60*1000) return cachedRates;
    if (!ratesPromise) ratesPromise=api.get('/api/currency/rates').then(response=>{
        const data=response.data;
        if(data?.success!==true || data.baseCurrency!=='USD' || Number(data.rates?.USD)!==1)throw Error('Verified exchange rates unavailable');
        cachedRates=data.rates;fetchedAt=Date.now();return cachedRates;
    }).finally(()=>{ratesPromise=null;});
    return ratesPromise;
}

export async function convertCurrencyAmount(amount, fromCurrency, toCurrency) {
    const numeric = Number(amount);
    const from = String(fromCurrency || '').toUpperCase();
    const to = String(toCurrency || '').toUpperCase();
    if (!Number.isFinite(numeric)) return 0;
    if (!from || !to || from === to) return numeric;

    const rates = await getRates();
    const fromRate = Number(rates[from]);
    const toRate = Number(rates[to]);
    if (!(fromRate > 0) || !(toRate > 0)) throw new Error(`Missing ${from}/${to} exchange rate`);
    return (numeric / fromRate) * toRate;
}

export async function convertWallet(wallet, targetCurrency) {
    const sourceCurrency = String(wallet.currency || targetCurrency || 'USD').toUpperCase();
    const target = String(targetCurrency || sourceCurrency).toUpperCase();
    if (sourceCurrency === target) return { ...wallet, currency: target };

    const [balance, escrow, allTimeReceived, allTimeExpenses] = await Promise.all([
        convertCurrencyAmount(wallet.balance, sourceCurrency, target),
        convertCurrencyAmount(wallet.escrow, sourceCurrency, target),
        convertCurrencyAmount(wallet.allTimeReceived, sourceCurrency, target),
        convertCurrencyAmount(wallet.allTimeExpenses, sourceCurrency, target),
    ]);
    const history = await Promise.all((wallet.history || []).map(async (transaction) => ({
        ...transaction,
        amount: await convertCurrencyAmount(
            transaction.amount,
            transaction.currency || sourceCurrency,
            target,
        ),
        currency: target,
    })));

    return { ...wallet, balance, escrow, history, allTimeReceived, allTimeExpenses, currency: target };
}
