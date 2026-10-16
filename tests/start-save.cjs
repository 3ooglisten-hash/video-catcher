// Start a save and explicitly continue past the encrypted-HLS key snapshot
// when the selected synthetic playlist requires one.
module.exports=async function startSave(page,selector='#start'){
  await page.locator(selector).click();
  await page.waitForFunction(()=>{
    const panel=document.getElementById('key-preflight');
    const state=document.getElementById('task-state')?.dataset.state;
    return !panel||!panel.hidden||['receiving','error','complete','warning','canceled','retrying','verifying','committing'].includes(state);
  });
  if(await page.locator('#key-preflight').isVisible())await page.locator('#key-preflight-proceed').click();
};
