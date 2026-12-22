import {initialize} from './config.mjs';
import {mobile,pairPhone} from './pair.mjs';

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const [password,secret] = input.split('\n');
let config;
if (process.argv[2] === 'paired') {
  const {token,port} = await pairPhone(secret);
  process.env.AICC_PORT = String(port);
  config = await initialize(password,'named',mobile,token);
} else {
  config = await initialize(password,process.argv[2],process.argv[3],secret);
}
console.log('Gateway → http://127.0.0.1:' + config.port);
