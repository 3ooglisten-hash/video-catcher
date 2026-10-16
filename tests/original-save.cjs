// Explicitly exercise the retained raw TS/fMP4/ZIP path. New default MP4
// remuxing is tested with real synthetic media in mp4-browser-test.cjs.
module.exports=async function originalSave(page,buffer=false){
  await page.locator('#save-method').evaluate(n=>n.open=true);
  if(buffer)await page.evaluate(()=>{window.originalPicker=window.showSaveFilePicker;window.showSaveFilePicker=undefined;});
  await page.locator('#original').click();
  await page.waitForFunction(()=>{
    const panel=document.getElementById('key-preflight'),state=document.getElementById('task-state')?.dataset.state;
    return !panel.hidden||['receiving','error','complete','canceled','warning'].includes(state);
  });
  if(await page.locator('#key-preflight').isVisible())await page.locator('#key-preflight-proceed').click();
  if(buffer)await page.evaluate(()=>{window.showSaveFilePicker=window.originalPicker;});
};
