import {initialize} from './config.mjs';
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const [password,token] = input.split('\n');
const config = await initialize(password,process.argv[2],process.argv[3],token);
console.log('Gateway → http://127.0.0.1:' + config.port);
