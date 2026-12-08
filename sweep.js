const E=require('./engine.js');
const T=E.DATA.TUNE;
function pickS(g){const s=g.schools;const lead=s.rage>=s.wind&&s.rage>=s.tank?'rage':(s.wind>=s.tank?'wind':'tank');
const pref={rage:['crit','critdmg','atk'],wind:['aspeed','lifesteal','speed'],tank:['hp','armor','atk']}[lead];
for(const id of pref){const i=g.pendingUpgrade.findIndex(u=>u.id===id);if(i>=0)return i;}return 0;}
function manage(g){
 for(let i=g.bag.length-1;i>=0;i--){const it=g.bag[i],cur=g.gear[it.slot];if(!cur||E.itemScore(it)>E.itemScore(cur)+2)E.equip(g,i);}
 for(let i=0;i<g.bag.length;i++){let done=false;for(let j=i+1;j<g.bag.length;j++){const A=g.bag[i],B=g.bag[j];if(A.slot===B.slot&&A.rarity<3&&B.rarity<3&&g.gold>=T.fuseCost&&Math.max(A.rarity,B.rarity)>=1){E.fuse(g,i,j);done=true;break;}}if(done)break;}
 while(g.bag.length>=T.bagSize-1){let w=0;for(let i=1;i<g.bag.length;i++)if(E.itemScore(g.bag[i])<E.itemScore(g.bag[w]))w=i;E.sell(g,w);}
}
function run(seed,smart){
 const g=E.newGame(seed);let tick=0;
 while(!g.over&&g.time<3600&&tick<200000){
  E.step(g,0.1);tick++;
  if(g.pendingUpgrade)E.applyUpgrade(g,smart?pickS(g):0);
  if(g.stageReady){if(smart&&g.player.hp/g.player.maxHp<0.65&&g.depth>2)E.stayStage(g);else E.nextStage(g);}
  if(smart&&tick%15===0)manage(g);
 }
 return {win:g.win,depth:g.depth,time:g.time};
}
const N=30;
console.log('hpGrow atkGrow | smartWin smartDepth smartMin | dumbWin dumbDepth');
for(const hpG of [0.145,0.17,0.195,0.22]){
  for(const atkG of [0.04,0.055,0.07]){
    T.enemyHpGrow=hpG;T.enemyAtkGrow=atkG;
    let sw=0,sd=0,st=0,dw=0,dd=0;
    for(let i=1;i<=N;i++){const r=run(i*7919,true);if(r.win)sw++;sd+=r.depth;st+=r.time;}
    for(let i=1;i<=N;i++){const r=run(i*7919,false);if(r.win)dw++;dd+=r.depth;}
    console.log(`${hpG.toFixed(3)} ${atkG.toFixed(3)} | ${(sw/N*100).toFixed(0).padStart(6)}% ${(sd/N).toFixed(1).padStart(9)} ${(st/N/60).toFixed(1).padStart(8)} | ${(dw/N*100).toFixed(0).padStart(6)}% ${(dd/N).toFixed(1)}`);
  }
}
