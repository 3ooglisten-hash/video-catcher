const {spawnSync}=require('node:child_process');const fs=require('node:fs');fs.mkdirSync('work',{recursive:true});
for(const name of fs.readdirSync('tests').filter(n=>n.endsWith('browser-test.cjs')).sort()){console.log('TEST '+name);const result=spawnSync(process.execPath,['tests/'+name],{stdio:'inherit',env:process.env});if(result.status!==0)process.exit(result.status || 1);}
