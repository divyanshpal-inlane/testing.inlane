import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { coursePreferenceSlots } from '../../src/lib/coursePreferences.ts';

// Execute the actual page's final checkout payload builder. This catches a
// correct displayed amount being replaced with the full course price at Pay.
const source=readFileSync(new URL('../../src/components/payment/PaymentPage.tsx',import.meta.url),'utf8');
const ast=ts.createSourceFile('PaymentPage.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
let builder;
function visit(node){
  if(ts.isVariableDeclaration(node)&&node.name.getText(ast)==='getPreparedPaymentData') builder=node.initializer.getText(ast);
  ts.forEachChild(node,visit);
}
visit(ast);assert.ok(builder);
function payload(paymentDetails,paymentOption){
  const code=ts.transpileModule('const prepare = '+builder+'; result=prepare();',{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  }).outputText;
  const context={paymentDetails,paymentOption,courseSelectionType:'predefined',roundPrice:Math.round,
    selectedModules:[],hasCompletedDemo:false,demoPaymentId:null,result:null};
  vm.runInNewContext(code,context);return context.result;
}
test('checkout charges 4000 to reach 50% or 9000 to settle a 10000 course with 1000 already paid',()=>{
  const details={amount:4000,totalAmount:10000,balanceAmount:9000,paymentPlan:'staged',amountPaid:1000,
    installment1Amount:4000,installment2Amount:5000,installmentType:'first_half',enrollmentId:'course'};
  assert.equal(payload(details,'installment').amount,4000);
  assert.equal(payload(details,'full').amount,9000);
  assert.equal(payload(details,'full').totalAmount,10000);
  assert.equal(payload(details,'full').enrollmentId,'course');
  assert.equal(payload({...details,amount:5000,balanceAmount:5000,installmentType:'second_half'},'installment').amount,5000);
});
test('ordinary course checkout remains unchanged',()=>{
  const details={amount:5000,totalAmount:10000,installment1Amount:5000,installment2Amount:5000,installmentType:'first_half'};
  assert.equal(payload(details,'full').amount,10000);
  assert.equal(payload(details,'installment').amount,5000);
});
test('saved availability highlights only requested days and fully covered time buckets',()=>{
  assert.deepEqual(coursePreferenceSlots({windows:[{days:['mon'],start:'09:00',end:'12:00'}]}),[{day_of_week:1,time_slot:'9-12'}]);
  assert.deepEqual(coursePreferenceSlots({windows:[{days:['mon'],start:'09:30',end:'11:30'}]}),[]);
  assert.equal(coursePreferenceSlots({flexible:true}).length,49);
  assert.deepEqual(coursePreferenceSlots(null),[]);
});
