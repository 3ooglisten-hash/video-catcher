// Report our own document through the authenticated extension message channel.
// This also covers navigation between extension pages when tabs.url is redacted.
chrome.runtime.sendMessage({type:'DOCUMENT_READY'}).catch(()=>{});
