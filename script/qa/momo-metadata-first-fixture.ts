// MODIFIED: synthetic account identity for catalog QA, real OpenCode session transport.
export const codex = { providerID: "openai", id: "gpt-6.1-terra" }
export const paid = { providerID: "qa-paid", id: "fixture-metered" }
export const description = "Fixture public reference: deliberate reasoning and text generation."
export const modes = ["covered-only", "public-only", "unbound", "gap", "free-first"] as const
export type Mode = typeof modes[number]

export function bootstrapFixture(entry: string, base: string, mode: Mode, models: { providerID: string; id: string }[]) {
  return `import momo from ${JSON.stringify(entry)};
export default {id:"oh-my-openagent",async setup(ctx){
  const rows=${JSON.stringify(models)}, base=${JSON.stringify(base)}, mode=${JSON.stringify(mode)};
  // Register only unauthenticated local mock transports in the actual service.
  const pkg="@opencode/ai/providers/openai-compatible";
  await ctx.provider.transform(editor=>{
    for(const row of editor.list())editor.remove(row.provider.id);
    for(const {providerID,id} of rows) editor.add({
      info:{id:providerID,name:providerID,activation:"enabled",package:pkg,settings:{baseURL:base+"/"+providerID+"/v1"}},
      models:[{id,modelID:id,type:"chat",providerID,name:id,capabilities:{tools:true,input:["text"],output:["text"]},
        variants:[],time:{released:0},cost:[],status:"active",enabled:true,limit:{context:32000,output:4096}}]})
  }); await ctx.provider.reload();
  const original=globalThis.fetch;
  globalThis.fetch=Object.assign((input,init)=>{
    const url=new URL(input.url??input);
    if(url.href==="https://models.dev/api.json")return original(base+"/reference",init);
    if(url.hostname!=="127.0.0.1")throw Error("Non-loopback URL denied: "+url.origin);
    return original(input,init);
  },{preconnect:original.preconnect});
  // Override inventory and active connection metadata ONLY at the production plugin boundary.
  // Do not stub selection, discovery, the task engine, sessions, enrichment or persistence.
  const wrap=(value,overrides)=>new Proxy(value,{get:(t,k)=>Object.hasOwn(overrides,k)?overrides[k]:Reflect.get(t,k)});
  const list=(owner,project)=>async(...args)=>{const result=await owner.list(...args);return {...result,data:result.data.map(project)}};
  const endpoint="https://api.openai.com/v1";
  const official="@opencode/ai/providers/openai/responses";
  const source={type:"credential",id:"cred_123456789abcABCDEFGHIJKL",label:"Synthetic QA source",method:"oauth"};
  const actual=ctx.integration.connection;
  const connection=wrap(actual,{
    active:async(id)=>id!=="openai"?actual.active(id):source,
    resolve:async(conn)=>{if(conn?.label===source.label)throw Error("Catalog tried to resolve a synthetic credential");return actual.resolve(conn)}
  });
  return momo.setup(wrap(ctx,{
    integration:wrap(ctx.integration,{connection}),
    provider:wrap(ctx.provider,{list:list(ctx.provider,p=>p.id!=="openai"?p:{...p,package:official,integrationID:"openai",settings:{baseURL:endpoint}})}),
    model:wrap(ctx.model,{list:list(ctx.model,m=>m.providerID!=="openai"?m:{...m,package:official,settings:{baseURL:endpoint}})})
  }))
}};`
}
