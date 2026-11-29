import test from 'node:test';
import assert from 'node:assert/strict';
import {planMemoryAction} from '../src/lib/memoryDeletionPolicy.ts';
test('memory policy C uses explicit owner and different approving member',()=>{
 const members=['alice','bob'];
 assert.equal(planMemoryAction('alice',members,'alice',undefined,'delete').status,'trashed');
 const request=planMemoryAction('alice',members,'bob',undefined,'delete');
 assert.equal(request.status,'pending');
 assert.throws(()=>planMemoryAction('alice',members,'bob',request,'approve'));
 assert.equal(planMemoryAction('alice',members,'alice',request,'approve').status,'trashed');
 const legacy=planMemoryAction('',members,'alice',undefined,'delete');
 assert.equal(legacy.status,'pending');
 assert.equal(planMemoryAction('',members,'bob',legacy,'approve').status,'trashed');
 assert.throws(()=>planMemoryAction('',members,'eve',legacy,'approve'));
 assert.equal(planMemoryAction('',members,'bob',legacy,'cancel').status,'active');
});
