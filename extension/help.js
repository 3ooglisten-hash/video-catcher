// Help: keep the section navigation in view and mark the section being read.
import './ui/page-chrome.mjs';
const links=[...document.querySelectorAll('.help-nav a[href^="#"]')];
const sections=links.map(link=>document.getElementById(link.hash.slice(1))).filter(Boolean);
let scheduled=false;
function update(){
  scheduled=false;
  const threshold=(document.querySelector('.help-nav')?.offsetHeight || 56)+24;
  let active=sections[0]?.id || '';
  for(const section of sections)if(section.getBoundingClientRect().top<=threshold)active=section.id;
  for(const link of links)link.classList.toggle('active',link.hash==='#'+active);
}
function onScroll(){
  if(scheduled)return;
  scheduled=true;
  requestAnimationFrame(update);
}
window.addEventListener('scroll',onScroll,{passive:true});
window.addEventListener('resize',onScroll);
window.addEventListener('hashchange',update);
update();
