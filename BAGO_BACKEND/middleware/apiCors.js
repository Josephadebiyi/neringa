// HTTP API methods include PATCH for incident actions and other partial updates.
// This does not bypass authentication, permissions, or CSRF origin validation.
export function apiCorsOptions(allowedOrigins) {
 return {
  origin:(origin,callback)=>{
   if(!origin||allowedOrigins.has(origin))return callback(null,true);
   return callback(new Error(`CORS: origin ${origin} not allowed`),false);
  },
  methods:['GET','POST','PUT','PATCH','DELETE','OPTIONS'],
  credentials:true,
  allowedHeaders:['Content-Type','Authorization','X-Device-Fingerprint','X-Platform'],
 };
}
