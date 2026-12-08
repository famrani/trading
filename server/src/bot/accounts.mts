/** Aliases are case-insensitive; resolved account identity always keys state and locks. */
export const accountAliases:Readonly<Record<string,{account:string;port:number}>>=Object.freeze({
 P:{account:'U7648331',port:7496},
 A:{account:'U7914923',port:7496},
 S:{account:'DUH673915',port:7497},
 F:{account:'U11743275',port:7496},
 I:{account:'U6466931',port:7496},
});
export function resolveAccount(value:string|undefined,portOverride?:string){
 const key=String(value??'').trim().toUpperCase();
 const mapped=accountAliases[key];
 if(!mapped&&!/^(DU[A-Z0-9]+|U\d+)$/.test(key))throw Error('--account must be P, A, S, F, I or an explicit IB account ID');
 const account=mapped?.account??key;
 const defaultPort=mapped?.port??(account.startsWith('DU')?7497:7496);
 const port=portOverride===undefined?defaultPort:Number(portOverride);
 if(!Number.isSafeInteger(port)||port<1||port>65535)throw Error('Invalid --port');
 return {account,port,alias:mapped?key:null};
}
