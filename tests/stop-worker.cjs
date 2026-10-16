// CDP can reuse the same service-worker target after restart. A Playwright
// Worker 'close' event does not prove a service-worker stop in this browser.
module.exports=async function stopWorker(cdp,scriptURL){
 let listener,timer;const stopped=new Promise((resolve,reject)=>{
  timer=setTimeout(()=>reject(new Error('Worker did not report stopped')),10000);
  listener=e=>{if(e.versions.some(v=>v.scriptURL===scriptURL && v.runningStatus==='stopped'))resolve();};
  cdp.on('ServiceWorker.workerVersionUpdated',listener);
 });
 try{await cdp.send('ServiceWorker.stopAllWorkers');await stopped;}finally{clearTimeout(timer);cdp.off('ServiceWorker.workerVersionUpdated',listener);}
};
