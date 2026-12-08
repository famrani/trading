/** Pure formatting helpers; logging must not mutate trading state. */
export function money(value:number){return Number.isFinite(value)?`$${value.toFixed(2)}`:'n/a';}
export function price(value:number){return Number.isFinite(value)&&value>0?value.toFixed(4):'n/a';}
export function pnlText(value:number,color=process.stdout.isTTY){
 const text=Number.isFinite(value)?`${value>=0?'+':'-'}${money(Math.abs(value))}`:'n/a';
 return color&&Number.isFinite(value)?`\x1b[${value>=0?'32':'31'}m${text}\x1b[0m`:text;
}
export function clockLabel(now=Date.now()){
 return new Intl.DateTimeFormat('en-GB',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(now));
}
export function dateTimeLabel(epoch:number){
 return new Intl.DateTimeFormat('en-GB',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(epoch))+' NY';
}
