import {afterAll,beforeAll,expect,it} from 'vitest';
import express from 'express';
import cors from 'cors';
import {apiCorsOptions} from '../middleware/apiCors.js';
let server,base,patchCalls=0;
beforeAll(async()=>{
 const app=express();app.use(cors(apiCorsOptions(new Set(['https://sendwithbago.com']))));
 app.patch('/incident',(_req,res)=>{patchCalls++;res.json({ok:true});});
 app.use((err,_req,res,_next)=>res.status(403).json({success:false}));
 await new Promise(resolve=>{server=app.listen(0,'127.0.0.1',resolve)});base=`http://127.0.0.1:${server.address().port}`;
});
afterAll(async()=>{await new Promise(resolve=>server.close(resolve));});
it('allows the trusted admin browser PATCH preflight with bearer and cookie credentials',async()=>{
 const response=await fetch(`${base}/incident`,{method:'OPTIONS',headers:{Origin:'https://sendwithbago.com','Access-Control-Request-Method':'PATCH','Access-Control-Request-Headers':'authorization,content-type'}});
 expect(response.status).toBe(204);
 expect(response.headers.get('access-control-allow-methods').split(',')).toContain('PATCH');
 expect(response.headers.get('access-control-allow-origin')).toBe('https://sendwithbago.com');
 expect(response.headers.get('access-control-allow-credentials')).toBe('true');
 expect(response.headers.get('access-control-allow-headers')).toContain('Authorization');
 expect(patchCalls).toBe(0);
});
it('keeps untrusted origins blocked',async()=>{
 const response=await fetch(`${base}/incident`,{method:'OPTIONS',headers:{Origin:'https://untrusted.example','Access-Control-Request-Method':'PATCH'}});
 expect(response.status).toBe(403);expect(response.headers.get('access-control-allow-origin')).toBeNull();
});
