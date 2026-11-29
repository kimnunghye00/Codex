import test from 'node:test';
import assert from 'node:assert/strict';
import {applyCleanupReceipt,verifiedCleanupReceipt,consentKeysForAccount,disabledConsentValue} from '../src/lib/accountLocalData.ts';
test('logout removes only unchanged server-confirmed records for the departing account',()=>{
 const a='meluni-location-visits:alice', b='route-scheduled-chat:alice', c='route-scheduled-chat:bob', d='route-local-schedules:alice';
 const data=new Map([[a,'[1]'],[b,'[2]'],[c,'[3]'],[d,'[4]']]);
 const storage={getItem:(k:string)=>data.get(k)??null};
 const receipt=verifiedCleanupReceipt('alice',storage,{[a]:'[1]',[b]:'[2]',[c]:'[3]',[d]:'different'});
 assert.deepEqual(receipt,{[a]:'[1]',[b]:'[2]'});
 data.set(b,'[new]');
 applyCleanupReceipt(storage,receipt,k=>data.delete(k));
 assert.equal(data.has(a),false);
 assert.equal(data.get(b),'[new]');
 assert.equal(data.get(c),'[3]');
 assert.equal(data.get(d),'[4]');
});
test('account departure disables only its GPS consent, retains pending revocation',()=>{
 const a='naner-location-consent-v3:alice:pair', b='naner-location-consent-v3:bob:pair', legacy='meluni-location-sharing:alice';
 const keys=[a,b,legacy];
 const storage={length:keys.length,key:(i:number)=>keys[i]??null,getItem:()=>null};
 assert.deepEqual(consentKeysForAccount('alice',storage),[a,legacy]);
 assert.equal(disabledConsentValue('{"enabled":true}'),null);
 const raw=JSON.stringify({enabled:true,consentId:'a'.repeat(36),updatedAt:'date'});
 assert.deepEqual(JSON.parse(disabledConsentValue(raw)!),{enabled:false,consentId:'a'.repeat(36),updatedAt:'date',pendingRevoke:true});
});
