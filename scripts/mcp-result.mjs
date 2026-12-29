// Keep this function self-contained so clients can copy mcpResult.toString() into functions.exec.
export function mcpResult(reply) {
  const fail=(code,message)=>({ok:false,code,message});
  const invalid=()=>fail("MCP_INVALID_RESPONSE","MCP 返回为空或格式无效");
  const toolError=()=>fail("MCP_TOOL_ERROR","MCP 报告失败，缺少有效错误详情");
  if(reply?.isError!==undefined && typeof reply.isError!=="boolean")return invalid();
  function result(data) {
    if(!data || typeof data!=="object" || Array.isArray(data))return;
    if(data.ok===false)return typeof data.code==="string" && data.code.trim()?data:toolError();
    if(data.ok===true)return reply?.isError?toolError():data;
  }
  const structured=result(reply?.structuredContent);
  if(structured)return structured;

  // Older clients only forward text. Never infer dispatch or replay from a missing result.
  const blocks=Array.isArray(reply?.content)?reply.content.filter(c=>c?.type==="text"):[];
  const raw=typeof reply==="string"?reply:blocks.length===1?blocks[0].text:undefined;
  if(typeof raw!=="string" || !raw.trim())return invalid();
  const text=raw.trim();
  if(/^This action was rejected due to unacceptable risk\.?(?:\s|$)/i.test(text)){
    const reason=/^Reason:[ \t]*([^\r\n]*)/im.exec(text.slice(0,512))?.[1]
      .slice(0,240).replace(/[\x00-\x1f\x7f]/g," ").trim();
    return fail("MCP_REJECTED",reason?"外层审核拒绝了请求。"+reason:"外层审核拒绝了请求");
  }
  if(/^(?:(?:this action|request|tool call|operation|user)\s+)?(?:was\s+)?cancell?ed\b|^(?:用户|请求|操作)?已取消/i.test(text))
    return fail("MCP_CANCELLED","MCP 调用已取消");
  try {
    return result(JSON.parse(text))??invalid();
  } catch {
    if(text.startsWith("{") || text.startsWith("["))return invalid();
    return fail("MCP_TEXT_RESPONSE","MCP 仅返回未识别的文本");
  }
}
