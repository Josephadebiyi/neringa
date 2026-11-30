import {defineConfig} from '@playwright/test';
export default defineConfig({testDir:'./browser-tests',fullyParallel:false,workers:1,timeout:45000,
 use:{baseURL:process.env.BAGO_WEB_TEST_URL || 'http://127.0.0.1:4175',headless:true,launchOptions:{executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'},screenshot:'only-on-failure'},
 reporter:[['list'],['json',{outputFile:'test-results/web-journeys.json'}]]});
