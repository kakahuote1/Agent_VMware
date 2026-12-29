import test from "node:test";
import assert from "node:assert/strict";
import {mcpResult} from "../scripts/mcp-result.mjs";

const text=value=>({content:[{type:"text",text:value}]});
const success={ok:true,generation:2,powerState:"running"};
const error={ok:false,code:"APPROVAL_REQUIRED",message:"需要审批",approvalId:"ticket"};
const rejected="This action was rejected due to unacceptable risk.\nReason: Request exceeds approval scope.";

test("structured VMware results take precedence and preserve error details",()=>{
  assert.deepEqual(mcpResult({structuredContent:success,...text(rejected)}),success);
  for(const isError of [true,false,undefined]){
    assert.deepEqual(mcpResult({structuredContent:error,isError,...text(JSON.stringify(success))}),error);
  }
});
test("older text replies support success and failure, including an unusable structured field",()=>{
  for(const data of [success,error]){
    assert.deepEqual(mcpResult(text(JSON.stringify(data))),data);
    assert.deepEqual(mcpResult({structuredContent:{},...text(JSON.stringify(data))}),data);
    assert.deepEqual(mcpResult(JSON.stringify(data)),data);
  }
});
test("an explicit MCP error cannot become a success",()=>{
  for(const reply of [{structuredContent:success},text(JSON.stringify(success)),{structuredContent:{ok:false},...text(JSON.stringify(success))}]){
    const result=mcpResult({...reply,isError:true});
    assert.equal(result.ok,false);
    assert.equal(result.code,"MCP_TOOL_ERROR");
  }
});
test("outer rejection retains a bounded reason only, cancellation never echoes raw text",()=>{
  for(const reply of [rejected,text(rejected),{isError:true,...text(rejected+"x".repeat(500)+"secret")},text(rejected+"\r\nsecret")]){
    const result=mcpResult(reply);
    assert.equal(result.ok,false);
    assert.equal(result.code,"MCP_REJECTED");
    assert.match(result.message,/Request exceeds approval scope/);
    assert.ok(result.message.length<=256);
    assert.doesNotMatch(JSON.stringify(result),/secret/);
    assert.deepEqual(Object.keys(result).sort(),["code","message","ok"]);
  }
  for(const message of ["Tool call cancelled by user","This action was canceled.","用户已取消"]){
    const result=mcpResult(text(message+" secret"));
    assert.equal(result.ok,false);
    assert.equal(result.code,"MCP_CANCELLED");
    assert.doesNotMatch(JSON.stringify(result),/secret/);
  }
});
test("unrecognized text, missing replies and invalid JSON fail without leaking input",()=>{
  const unknown=mcpResult(text("secret: APPROVAL_REQUIRED"));
  assert.equal(unknown.ok,false);
  assert.equal(unknown.code,"MCP_TEXT_RESPONSE");
  assert.doesNotMatch(JSON.stringify(unknown),/secret/);
  for(const reply of [null,undefined,{},[],{content:[]},{content:[null]},text(12),text(" "),text("{secret"),text("null"),
    text('[{"ok":true}]'),text('{"ok":"true","secret":1}'),{isError:"false",structuredContent:success},
    {content:[...text("secret").content,...text(JSON.stringify(success)).content]}]){
    const result=mcpResult(reply);
    assert.equal(result.ok,false);
    assert.equal(result.code,"MCP_INVALID_RESPONSE");
    assert.doesNotMatch(JSON.stringify(result),/secret/);
  }
});
test("the function source runs independently of module bindings",()=>{
  const standalone=Function("return ("+mcpResult.toString()+")")();
  for(const reply of [{structuredContent:error},text(JSON.stringify(success)),text(rejected),text("cancelled"),text("{"),undefined]){
    assert.deepEqual(standalone(reply),mcpResult(reply));
  }
});
