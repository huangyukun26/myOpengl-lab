"use strict";
// PBR Lighting Lab — faithful LearnOpenGL 7x7 sphere grid with four analytic point lights.
// Rendering path: CPU uniforms -> Vertex shader -> World-space varying -> Cook-Torrance FS -> Tone map/Gamma.
// Diagnostics are output modes of the SAME fragment shader; they do not change the scene or invent IBL.
(() => {
const canvas=document.getElementById("scene"), status=document.getElementById("status");
const gl=canvas.getContext("webgl2",{antialias:true,alpha:false,depth:true,preserveDrawingBuffer:false});
if(!gl){status.textContent="需要支持 WebGL2 的浏览器";return;}

const vs = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec2 aUV;   // Textured PBR: sphere texture coordinates

uniform mat4 uViewProjection;
uniform vec3 uOffset;
uniform float uScale;

out vec3 WorldPos;
out vec3 Normal;
out vec2 TexCoords;               // interpolated UV for fragment textures
void main(){
    // 官方示例每个球仅平移，法线不用额外逆转置矩阵。
    WorldPos = aPos*uScale + uOffset;
    Normal = aNormal;
    TexCoords = aUV;
    gl_Position = uViewProjection * vec4(WorldPos,1.0);
}`;

const fs = `#version 300 es
precision highp float;
in vec3 WorldPos;
in vec3 Normal;
in vec2 TexCoords;
out vec4 FragColor;

uniform vec3 uCamPos;
uniform vec3 uAlbedo;
uniform float uMetallic;
uniform float uRoughness;
uniform float uAO;
uniform vec3 uLightPositions[4];
uniform vec3 uLightColors[4];
uniform float uLightScale;
uniform int uViewMode;
uniform int uLamp;
// Five PBR texture maps: albedo uses sRGB; all numeric data maps stay linear.
uniform sampler2D uAlbedoMap;
uniform sampler2D uNormalMap;
uniform sampler2D uMetallicMap;
uniform sampler2D uRoughnessMap;
uniform sampler2D uAOMap;
uniform bool uTextured;
uniform vec3 uUseMap;     // x=albedo, y=metallic, z=roughness
uniform vec2 uUseOtherMap;// x=normal, y=AO
uniform float uNormalStrength;
uniform float uTile;
uniform float uToneEnabled;
uniform float uGammaEnabled;
uniform float uLightEnabled[4];

const float PI=3.14159265359;

// D = 微平面法线分布密度，roughness -> alpha=roughness^2。
float DistributionGGX(vec3 N,vec3 H,float roughness){
    float a=roughness*roughness;
    float a2=a*a;
    float NdotH=max(dot(N,H),0.0);
    float t=NdotH*NdotH*(a2-1.0)+1.0;
    return a2/max(PI*t*t,0.000001);
}
// G1 = 沿某个方向的微平面可见性近似；直接光照采用 k=(r+1)^2/8。
float GeometrySchlickGGX(float NdotX,float roughness){
    float r=roughness+1.0;
    float k=r*r/8.0;
    return NdotX/max(NdotX*(1.0-k)+k,0.000001);
}
// G = 从相机可见(Masking) * 能被光照到(Shadowing)。
float GeometrySmith(vec3 N,vec3 V,vec3 L,float roughness){
    return GeometrySchlickGGX(max(dot(N,V),0.0),roughness)
         * GeometrySchlickGGX(max(dot(N,L),0.0),roughness);
}
// F = 微面界面反射份额；正入射返回 F0，掠射方向趋近 1。
vec3 FresnelSchlick(float cosTheta,vec3 F0){
    return F0+(vec3(1.0)-F0)*pow(clamp(1.0-cosTheta,0.0,1.0),5.0);
}

// LearnOpenGL Textured PBR: construct the per-fragment TBN from WorldPos and UV derivatives.
// This avoids the need for a precomputed tangent vertex attribute in a sphere mesh.
vec3 normalFromMap(vec3 N, vec2 uv) {
    vec3 sampled = texture(uNormalMap, uv).xyz * 2.0 - 1.0;
    sampled.xy *= uNormalStrength;  // 0 -> flat tangent-space normal (0,0,1)
    sampled = normalize(sampled);

    vec3 dp1 = dFdx(WorldPos), dp2 = dFdy(WorldPos);
    vec2 duv1 = dFdx(uv), duv2 = dFdy(uv);
    vec3 dp2perp = cross(dp2, N);
    vec3 dp1perp = cross(N, dp1);
    vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
    vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
    float scale = inversesqrt(max(max(dot(T,T), dot(B,B)), 0.000001));
    return normalize(mat3(T*scale, B*scale, N) * sampled);
}

void main(){
    if(uLamp==1){
        FragColor=vec4(vec3(1.0),1.0);
        return;
    }

    vec3 N=normalize(Normal);
    vec3 V=normalize(uCamPos-WorldPos);
    vec2 uv=TexCoords*uTile; // user can inspect repeated textures on a sphere

    // Uniform mode reproduces the original 7x7 direct-lighting demo.
    vec3 albedo=uAlbedo;
    float metallic=clamp(uMetallic,0.0,1.0);
    float roughness=clamp(uRoughness,0.045,1.0);
    float ao=uAO;

    if (uTextured) {
        // Albedo map is an sRGB color texture; decode before PBR arithmetic.
        vec3 sampledAlbedo=texture(uAlbedoMap,uv).rgb;
        vec3 linearAlbedo=pow(sampledAlbedo,vec3(2.2));
        if(uUseMap.x>0.5) albedo=linearAlbedo;
        // The metallic, roughness, and AO maps are DATA, never Gamma decode.
        if(uUseMap.y>0.5) metallic=texture(uMetallicMap,uv).r;
        if(uUseMap.z>0.5) roughness=texture(uRoughnessMap,uv).r;
        if(uUseOtherMap.y>0.5) ao*=texture(uAOMap,uv).r;
        // Normal map is tangent-space: encoded RGB -> [-1,+1] -> World Space TBN.
        if(uUseOtherMap.x>0.5) N=normalFromMap(N,uv);
    }
    roughness=max(roughness,0.045);
    // Raw texture channels: see exactly what inputs reach the BRDF.
    if(uViewMode==8) {FragColor=vec4(pow(albedo,vec3(1.0/2.2)),1.0);return;}
    if(uViewMode==9) {FragColor=vec4(N*0.5+0.5,1.0);return;}
    if(uViewMode==10){FragColor=vec4(vec3(metallic),1.0);return;}
    if(uViewMode==11){FragColor=vec4(vec3(roughness),1.0);return;}
    if(uViewMode==12){FragColor=vec4(vec3(ao),1.0);return;}
    vec3 F0=mix(vec3(0.04),albedo,metallic);
    vec3 Lo=vec3(0.0);

    // Debug 通道累积每盏点光源的贡献；用光源贡献加权便于观察。
    float dAccum=0.0,gAccum=0.0,ndotlAccum=0.0,lightWeight=0.0;
    vec3 fAccum=vec3(0.0),diffuseAccum=vec3(0.0),specularAccum=vec3(0.0);

    for(int i=0;i<4;i++){
        // 片元到光源方向 L，以及 H = normalize(V+L)。
        vec3 toLight=uLightPositions[i]-WorldPos;
        float distance=length(toLight);
        vec3 L=toLight/max(distance,0.0001);
        vec3 H=normalize(V+L);

        // 官方理想点光源：入射贡献随距离平方反比衰减。
        vec3 radiance=uLightColors[i]*uLightScale*uLightEnabled[i]/max(distance*distance,0.0001);
        float NdotL=max(dot(N,L),0.0);
        float NdotV=max(dot(N,V),0.0);
        if(NdotL<=0.0||NdotV<=0.0)continue;

        float D=DistributionGGX(N,H,roughness);
        float G=GeometrySmith(N,V,L,roughness);
        vec3 F=FresnelSchlick(max(dot(H,V),0.0),F0);

        // Cook–Torrance 镜面 BRDF：D*G*F / [4*(N·L)*(N·V)]。
        vec3 specular=(D*G*F)/max(4.0*NdotV*NdotL,0.0001);
        // F 已在 specular 中，千万不要再乘一次 kS。
        vec3 kD=(vec3(1.0)-F)*(1.0-metallic);
        vec3 diffuse=kD*albedo/PI;

        // 反射率方程的点光源离散形式：材质 BRDF * 入射贡献 * 余弦。
        vec3 diffLight=diffuse*radiance*NdotL;
        vec3 specLight=specular*radiance*NdotL;
        Lo+=diffLight+specLight;

        diffuseAccum+=diffLight;
        specularAccum+=specLight;
        float w=dot(radiance,vec3(0.2126,0.7152,0.0722))*NdotL;
        dAccum+=D*w;gAccum+=G*w;fAccum+=F*w;
        ndotlAccum+=NdotL*w;lightWeight+=w;
    }

    // LearnOpenGL 暂用 0.03 常数近似环境光；不是 IBL 积分。
    vec3 ambient=vec3(0.03)*albedo*ao;
    vec3 hdr=ambient+Lo;

    if(uViewMode==1)hdr=diffuseAccum;
    if(uViewMode==2)hdr=specularAccum;
    if(uViewMode==3){
        // D 是密度且可能 >1，用 d/(1+d) 显示映射而非宣称其是百分比。
        float d=dAccum/max(lightWeight,0.000001);
        hdr=vec3(d/(1.0+d));
    }
    if(uViewMode==4)hdr=vec3(gAccum/max(lightWeight,0.000001));
    if(uViewMode==5)hdr=fAccum/max(lightWeight,0.000001);
    if(uViewMode==6)hdr=N*0.5+0.5;
    if(uViewMode==7)hdr=vec3(ndotlAccum/max(lightWeight,0.000001));

    // Debug 的 D/G/F/Normal/NdotL 是教学可视化，不做第二次 tone mapping。
    if(uViewMode>=3){
        FragColor=vec4(clamp(hdr,0.0,1.0),1.0);
        return;
    }
    // HDR -> Reinhard tone mapping -> linear to display gamma approximation。
    vec3 mapped=(uToneEnabled>0.5)?hdr/(hdr+vec3(1.0)):clamp(hdr,0.0,1.0);
    if(uGammaEnabled>0.5) mapped=pow(mapped,vec3(1.0/2.2));
    FragColor=vec4(mapped,1.0);
}`;

function compile(type,source){
    const shader=gl.createShader(type);gl.shaderSource(shader,source);gl.compileShader(shader);
    if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS)){
        const err=gl.getShaderInfoLog(shader);gl.deleteShader(shader);throw new Error(err);
    }return shader;
}
function makeProgram(){
    const p=gl.createProgram(),v=compile(gl.VERTEX_SHADER,vs),f=compile(gl.FRAGMENT_SHADER,fs);
    gl.attachShader(p,v);gl.attachShader(p,f);gl.linkProgram(p);
    gl.deleteShader(v);gl.deleteShader(f);
    if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(p));
    return p;
}
let program;
try{program=makeProgram();}catch(e){status.textContent="Shader 编译失败："+e.message;console.error(e);return;}
gl.useProgram(program);

// Latitude/longitude sphere, indexed triangles; positive outward winding.
function createSphere(segments=64,rings=64){
    const verts=[],inds=[];
    for(let y=0;y<=rings;y++){
        const theta=y*Math.PI/rings,st=Math.sin(theta),ct=Math.cos(theta);
        for(let x=0;x<=segments;x++){
            const phi=x*2*Math.PI/segments;
            const nx=st*Math.cos(phi),ny=ct,nz=st*Math.sin(phi);
            verts.push(nx,ny,nz,nx,ny,nz,x/segments,1-y/rings);
        }
    }
    for(let y=0;y<rings;y++)for(let x=0;x<segments;x++){
        const a=y*(segments+1)+x,b=a+segments+1;
        // Counter-clockwise when viewed from outside the sphere: outward-facing triangles.
        inds.push(a,a+1,b,b,a+1,b+1);
    }
    const vao=gl.createVertexArray();gl.bindVertexArray(vao);
    const vb=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,vb);
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(verts),gl.STATIC_DRAW);
    const eb=gl.createBuffer();gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,eb);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint16Array(inds),gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,3,gl.FLOAT,false,32,0);
    gl.enableVertexAttribArray(1);gl.vertexAttribPointer(1,3,gl.FLOAT,false,32,12);
    gl.enableVertexAttribArray(2);gl.vertexAttribPointer(2,2,gl.FLOAT,false,32,24);
    gl.bindVertexArray(null);
    return {vao,count:inds.length};
}
const sphere=createSphere();
const uniform=n=>gl.getUniformLocation(program,n);
const u={
    vp:uniform("uViewProjection"),offset:uniform("uOffset"),scale:uniform("uScale"),
    camera:uniform("uCamPos"),albedo:uniform("uAlbedo"),metal:uniform("uMetallic"),
    rough:uniform("uRoughness"),ao:uniform("uAO"),intensity:uniform("uLightScale"),
    mode:uniform("uViewMode"),lamp:uniform("uLamp"),
    lights:[0,1,2,3].map(i=>uniform("uLightPositions["+i+"]")),
    colors:[0,1,2,3].map(i=>uniform("uLightColors["+i+"]")),
    albedoMap:uniform("uAlbedoMap"), normalMap:uniform("uNormalMap"),
    metallicMap:uniform("uMetallicMap"), roughnessMap:uniform("uRoughnessMap"), aoMap:uniform("uAOMap"),
    textured:uniform("uTextured"), useMap:uniform("uUseMap"), useOther:uniform("uUseOtherMap"),
    normalStrength:uniform("uNormalStrength"), tile:uniform("uTile"),
    tone:uniform("uToneEnabled"), gamma:uniform("uGammaEnabled"),
    enabledLights:uniform("uLightEnabled[0]")
};
const lights=[[-10,10,10],[10,10,10],[-10,-10,10],[10,-10,10]];
const lightColor=[300,300,300];

function perspective(fovy,aspect,near,far){
    const f=1/Math.tan(fovy/2),nf=1/(near-far);
    return new Float32Array([f/aspect,0,0,0, 0,f,0,0, 0,0,(far+near)*nf,-1, 0,0,2*far*near*nf,0]);
}
function lookAt(eye,center,up){
    let z=[eye[0]-center[0],eye[1]-center[1],eye[2]-center[2]];
    let len=Math.hypot(...z);z=z.map(a=>a/len);
    let x=[up[1]*z[2]-up[2]*z[1],up[2]*z[0]-up[0]*z[2],up[0]*z[1]-up[1]*z[0]];
    len=Math.hypot(...x);x=x.map(a=>a/len);
    const y=[z[1]*x[2]-z[2]*x[1],z[2]*x[0]-z[0]*x[2],z[0]*x[1]-z[1]*x[0]];
    return new Float32Array([x[0],y[0],z[0],0,x[1],y[1],z[1],0,x[2],y[2],z[2],0,
        -(x[0]*eye[0]+x[1]*eye[1]+x[2]*eye[2]),
        -(y[0]*eye[0]+y[1]*eye[1]+y[2]*eye[2]),
        -(z[0]*eye[0]+z[1]*eye[1]+z[2]*eye[2]),1]);
}
function mul(a,b){const o=new Float32Array(16);for(let c=0;c<4;c++)for(let r=0;r<4;r++){
    o[c*4+r]=a[0*4+r]*b[c*4+0]+a[1*4+r]*b[c*4+1]+a[2*4+r]*b[c*4+2]+a[3*4+r]*b[c*4+3];
}return o;}

let yaw=0,pitch=0,distance=25,viewMode=0;
const state={row:-1,col:-1,metal:.5,rough:.5,albedo:[0.5,0.0,0.0],ao:1,intensity:1,
  textured:false,focus:false,normalStrength:1,tile:3, tone:true,gamma:true,lights:[1,1,1,1],
  maps:{albedo:true,normal:true,metallic:true,roughness:true,ao:true}};
let pressed=false,lastX=0,lastY=0;
const resetCamera=()=>{yaw=0;pitch=0;distance=25;};
canvas.addEventListener("pointerdown",e=>{pressed=true;lastX=e.clientX;lastY=e.clientY;canvas.setPointerCapture(e.pointerId);});
canvas.addEventListener("pointermove",e=>{if(!pressed)return;yaw+=(e.clientX-lastX)*0.005;pitch=Math.max(-1.35,Math.min(1.35,pitch+(e.clientY-lastY)*0.005));lastX=e.clientX;lastY=e.clientY;});
canvas.addEventListener("pointerup",()=>pressed=false);
canvas.addEventListener("pointercancel",()=>pressed=false);
canvas.addEventListener("wheel",e=>{e.preventDefault();distance=Math.max(12,Math.min(55,distance*Math.exp(e.deltaY*.001)));},{passive:false});
window.addEventListener("keydown",e=>{if(e.code==="KeyR")resetCamera();});
document.getElementById("resetCamera").onclick=resetCamera;

const rowSel=document.getElementById("row"),colSel=document.getElementById("col");
rowSel.onchange=()=>state.row=+rowSel.value;
colSel.onchange=()=>state.col=+colSel.value;
for(const [id,key] of [["metallic","metal"],["roughness","rough"],["ao","ao"],["intensity","intensity"]]){
    const input=document.getElementById(id),value=document.getElementById(id+"-val");
    input.oninput=()=>{state[key]=+input.value;value.textContent=state[key].toFixed(2);};
}
document.getElementById("albedo").oninput=e=>{
    const v=e.target.value;
    // HTML color input is sRGB; decode to linear RGB before BRDF calculations.
    state.albedo=[1,3,5].map(i=>parseInt(v.slice(i,i+2),16)/255)
      .map(v=>v<=.04045?v/12.92:Math.pow((v+.055)/1.055,2.4));
};
document.getElementById("albedo").dispatchEvent(new Event("input"));
const tabs=[...document.querySelectorAll("[data-view]")];
const modes={final:0,diffuse:1,specular:2,D:3,G:4,F:5,normal:6,ndotl:7,texAlbedo:8,texNormal:9,texMetallic:10,texRoughness:11,texAO:12};
tabs.forEach(b=>b.onclick=()=>{viewMode=modes[b.dataset.view];tabs.forEach(t=>t.classList.toggle("active",t===b));});
// Procedural TEXTURE assets: deterministic example maps, generated in browser, no broken external URLs.
// They illustrate the five texture channels of the LearnOpenGL Textured PBR workflow.
const textureNames=["albedo","normal","metallic","roughness","ao"];
const maps=Object.fromEntries(textureNames.map(k=>[k,null]));
const textureSize=256;
function texel(x,y){
    // Seamless periodic height field used for a stamped/woven material example.
    const sx=Math.sin(2*Math.PI*x/textureSize),sy=Math.sin(2*Math.PI*y/textureSize);
    const gx=Math.sin(16*Math.PI*x/textureSize),gy=Math.sin(16*Math.PI*y/textureSize);
    return 0.38*sx*sy + 0.16*gx*gy;
}
function pixel(type,x,y){
    const h=texel(x,y), groove=Math.abs(Math.sin(8*Math.PI*x/textureSize)*Math.sin(8*Math.PI*y/textureSize));
    const metalStripe=(Math.sin(4*Math.PI*x/textureSize)>0.25)?1:0.05;
    if(type==="albedo"){
        // Intentional sRGB encoded artist color, decoded exactly once in FS.
        const k=.6+.33*h,accent=.78+.22*groove;
        return [Math.round(190*k*accent),Math.round(121*k),Math.round(78*k),255];
    }
    if(type==="normal"){
        // Height -> tangent-space normal via a centered finite difference.
        const dx=(texel(x+1,y)-texel(x-1,y))*1.4;
        const dy=(texel(x,y+1)-texel(x,y-1))*1.4;
        const l=Math.hypot(dx,dy,1);
        return [Math.round(255*(1-dx/l)/2),Math.round(255*(1-dy/l)/2),Math.round(255*(1+1/l)/2),255];
    }
    if(type==="metallic"){const g=Math.round(metalStripe*255);return [g,g,g,255];}
    if(type==="roughness"){const g=Math.round(255*(0.22+0.58*groove));return [g,g,g,255];}
    const g=Math.round(255*(0.65+0.35*(1-groove)));return [g,g,g,255];
}
function createProceduralTexture(kind){
    const image=new Uint8Array(textureSize*textureSize*4);
    const preview=document.getElementById("preview-"+kind);
    const context=preview.getContext("2d");
    const data=context.createImageData(textureSize,textureSize);
    for(let y=0;y<textureSize;y++)for(let x=0;x<textureSize;x++){
        const idx=(y*textureSize+x)*4;
        const color=pixel(kind,x,y);
        for(let c=0;c<4;c++){
            // Canvas preview starts at upper-left, OpenGL texture UV starts at lower-left.
            data.data[idx+c]=color[c];
            const flipped=((textureSize-1-y)*textureSize+x)*4+c;
            image[flipped]=color[c];
        }
    }
    context.putImageData(data,0,0);
    // On-GPU texture stays RGBA8: color decoding is handled explicitly in shader.
    const tex=gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D,tex);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,textureSize,textureSize,0,gl.RGBA,gl.UNSIGNED_BYTE,image);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.REPEAT);
    gl.generateMipmap(gl.TEXTURE_2D);
    return tex;
}
textureNames.forEach((name,i)=>{
    maps[name]=createProceduralTexture(name);
    gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,maps[name]);
});
gl.useProgram(program);
[u.albedoMap,u.normalMap,u.metallicMap,u.roughnessMap,u.aoMap].forEach((location,i)=>gl.uniform1i(location,i));

// Teaching controls
const materialMode=document.getElementById("material-mode");
materialMode.onchange=()=>{state.textured=materialMode.value==="textured";updateLesson();};
const focus=document.getElementById("focus");
focus.onchange=()=>{state.focus=focus.checked;updateLesson();};
for(const name of textureNames){
    document.getElementById("map-"+name).onchange=e=>{state.maps[name]=e.target.checked;updateLesson();};
}
for(const [id,key] of [["normal-strength","normalStrength"],["tile","tile"]]){
    const el=document.getElementById(id);
    el.oninput=()=>{state[key]=+el.value;document.getElementById(id+"-val").textContent=state[key].toFixed(2);};
}
for(const [id,key] of [["tone","tone"],["gamma","gamma"]]){
    document.getElementById(id).onchange=e=>{state[key]=e.target.checked;updateLesson();};
}
for(let i=0;i<4;i++){
    document.getElementById("light-"+i).onchange=e=>{state.lights[i]=e.target.checked?1:0;updateLesson();};
}
const lessonText={
    final:"最终颜色 = (Ambient + Σ每盏灯的BRDF×radiance×N·L) → Tone Mapping → Gamma。",
    diffuse:"Diffuse 是每盏灯的 Lambert 漫反射累加。将 Metallic=1，会看到这一项趋于零。",
    specular:"Specular 是 Cook–Torrance 镜面 BRDF 对光源的响应；粗糙度改变它的高光宽度。",
    D:"D（GGX）是法线方向密度，不是百分比；预览通过 D/(1+D) 进行压缩。",
    G:"G（Smith）是灯光 Shadowing × 相机 Masking，改变相机视角观察掠射处的变化。",
    F:"F（Schlick）是界面反射份额，由 F0 和 H·V 决定；金属 F0 是有色的。",
    normal:"世界空间法线的 RGB 编码。纹理模式下开启 Normal Map 可以观察方向的变化。",
    ndotl:"N·L 是入射光对宏观表面的投影余弦；这不是 NDF，也不是 G。",
    texAlbedo:"Albedo Map：颜色纹理在着色器中从 sRGB 转成线性颜色，再参与 BRDF。",
    texNormal:"Normal Map：解码 RGB 到切线空间 [-1,1]，用 TBN 转到世界空间。",
    texMetallic:"Metallic Map：R 通道控制每个片元的金属度，数据保持线性。",
    texRoughness:"Roughness Map：R 通道决定每个片元的 GGX/Smith 粗糙度，数据保持线性。",
    texAO:"AO Map：R 通道只调节本教程的近似 Ambient，不影响直接光源。"
};
function updateLesson(){
    const key=tabs.find(x=>x.classList.contains("active"))?.dataset.view||"final";
    document.getElementById("lesson").textContent=lessonText[key];
    document.getElementById("material-mode-tip").textContent=state.textured
        ?"纹理 PBR：五张浏览器内程序化示例贴图按 UV 逐片元采样，可逐张开关。它们不是官方外部材质贴图素材。"
        :"Uniform PBR：官方 7×7 梯度材质，所有材质参数在球表面保持常量。";
}
tabs.forEach(b=>b.addEventListener("click",updateLesson));
updateLesson();

// User-supplied maps are decoded entirely in the local browser; no network uploads.
// Resize to 256x256 for consistent filtering and predictable VRAM usage.
for (const [unit,name] of textureNames.entries()) {
    const upload=document.getElementById("upload-"+name);
    upload.onchange=async()=>{
        const file=upload.files&&upload.files[0];
        if(!file)return;
        if(!file.type.startsWith("image/")||file.size>10*1024*1024){
            status.textContent="请选择小于 10 MB 的图片";return;
        }
        try {
            const bitmap=await createImageBitmap(file);
            const preview=document.getElementById("preview-"+name);
            const ctx=preview.getContext("2d");
            ctx.clearRect(0,0,256,256);
            ctx.drawImage(bitmap,0,0,256,256);
            bitmap.close();
            const data=ctx.getImageData(0,0,256,256);
            gl.activeTexture(gl.TEXTURE0+unit);
            gl.bindTexture(gl.TEXTURE_2D,maps[name]);
            // Flip preview rows so GPU UV orientation matches the image shown in the UI.
            const flipped=new Uint8Array(256*256*4);
            for(let y=0;y<256;y++){
                const from=y*256*4,to=(255-y)*256*4;
                flipped.set(data.data.subarray(from,from+256*4),to);
            }
            gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,256,256,0,gl.RGBA,gl.UNSIGNED_BYTE,flipped);
            gl.generateMipmap(gl.TEXTURE_2D);
            const checkbox=document.getElementById("map-"+name);
            checkbox.checked=true;checkbox.dispatchEvent(new Event("change"));
            materialMode.value="textured";materialMode.dispatchEvent(new Event("change"));
            status.textContent="已本地加载 "+name+" 贴图";
        }catch(e){console.error(e);status.textContent="贴图读取失败："+e.message;}
    };
}

// Code-reading stages are short annotated excerpts, not a second renderer.
const codeStages={
    cpu:{
        description:"同一份 VAO/EBO 球体网格，CPU 通过 Uniform 给每次 draw 不同的 Metallic / Roughness 与世界位置。",
        lines:[
            "// CPU：同一个球体模型，循环画 7×7 个材质球",
            "for (let row = 0; row < 7; row++)",
            "  for (let col = 0; col < 7; col++) {",
            "    const metallic = row / 7;                 // 行改变金属度",
            "    const roughness = Math.max(col/7, .05);  // 列改变粗糙度",
            "    gl.uniform1f(u.metal, metallic);         // 当前球的材质参数",
            "    gl.uniform1f(u.rough, roughness);",
            "    gl.uniform3f(u.offset, (col-3)*2.5, (row-3)*2.5, 0);",
            "    gl.drawElements(gl.TRIANGLES,sphere.count,gl.UNSIGNED_SHORT,0);",
            "  }"
        ]},
    vertex:{
        description:"顶点增加 UV 属性。VS 输出 WorldPos、Normal 和 TexCoords，光栅化插值后 FS 才能对每一个像素读取纹理。",
        lines:[
            "layout(location=0) in vec3 aPos;     // 世界位置的模型空间输入",
            "layout(location=1) in vec3 aNormal;  // 顶点宏观法线",
            "layout(location=2) in vec2 aUV;      // 新增 UV",
            "out vec3 WorldPos;",
            "out vec3 Normal;",
            "out vec2 TexCoords;",
            "void main(){",
            "    WorldPos=aPos*uScale+uOffset;   // 模型 → 世界坐标",
            "    Normal=aNormal;                 // 球体仅平移和统一缩放",
            "    TexCoords=aUV;                 // 传入光栅化插值阶段",
            "    gl_Position=uViewProjection*vec4(WorldPos,1.0);",
            "}"
        ]},
    texture:{
        description:"颜色图与数据图不能混为一谈。Albedo 需要 sRGB→线性解码；Metallic / Roughness / AO 是数值贴图，直接取 R 通道。",
        lines:[
            "vec2 uv=TexCoords*uTile;                  // 可调 UV 重复次数",
            "vec3 albedo=pow(texture(uAlbedoMap,uv).rgb,vec3(2.2));",
            "// ↑ sRGB 颜色编码 → 线性 RGB，才参与 BRDF",
            "float metallic=texture(uMetallicMap,uv).r;   // 线性数值",
            "float roughness=texture(uRoughnessMap,uv).r; // 线性数值",
            "float ao=texture(uAOMap,uv).r;               // 只影响 ambient",
            "vec3 N=normalFromMap(normalize(Normal),uv); // 见下一阶段"
        ]},
    normal:{
        description:"Normal Map 存储的是切线空间方向。dFdx/dFdy 估算 UV 轴在世界中的切线方向，构造 TBN 后才能正确照亮球面。",
        lines:[
            "vec3 mapNormal=texture(uNormalMap,uv).rgb*2.0-1.0;",
            "mapNormal.xy*=uNormalStrength;       // 可调凹凸强度",
            "mapNormal=normalize(mapNormal);",
            "vec3 dp1=dFdx(WorldPos),dp2=dFdy(WorldPos);",
            "vec2 duv1=dFdx(uv),duv2=dFdy(uv);",
            "vec3 dp2perp=cross(dp2,N),dp1perp=cross(N,dp1);",
            "vec3 T=dp2perp*duv1.x+dp1perp*duv2.x;",
            "vec3 B=dp2perp*duv1.y+dp1perp*duv2.y;",
            "float s=inversesqrt(max(max(dot(T,T),dot(B,B)),0.000001));",
            "N=normalize(mat3(T*s,B*s,N)*mapNormal); // Tangent → World"
        ]},
    brdf:{
        description:"材质在这一步变成 BRDF：D 算方向密度，G 算微观遮挡，F 算界面反射份额；外面的光照项还没乘进来。",
        lines:[
            "vec3 H=normalize(V+L);                    // 理想微面法线",
            "float D=DistributionGGX(N,H,roughness);  // NDF",
            "float G=GeometrySmith(N,V,L,roughness);  // 双向可见性",
            "vec3 F0=mix(vec3(.04),albedo,metallic);  // 金属的 F0 有颜色",
            "vec3 F=FresnelSchlick(max(dot(H,V),0.),F0);",
            "vec3 specular=D*G*F/max(4.*NdotV*NdotL,0.0001);",
            "vec3 kD=(vec3(1.)-F)*(1.-metallic);",
            "vec3 diffuse=kD*albedo/PI;",
            "vec3 brdf=diffuse+specular;              // f_r",
            "// specular 里已有 F，不能再 * kS"
        ]},
    lights:{
        description:"每一盏点光源都要重新求自己的 L 和 H，再重新计算 BRDF，最后乘 radiance 与 N·L，加到 Lo。",
        lines:[
            "vec3 Lo=vec3(0);",
            "for (int i=0;i<4;i++){",
            "  vec3 toLight=lightPos[i]-WorldPos;       // 片元到灯",
            "  float dist=length(toLight);",
            "  vec3 L=toLight/max(dist,0.0001);        // 本盏灯的方向",
            "  vec3 radiance=lightColor[i]/max(dist*dist,0.0001);",
            "  float NdotL=max(dot(N,L),0.0);",
            "  // 此处重新用本盏灯的 L/H 计算 D、G、F、BRDF",
            "  Lo += brdf*radiance*NdotL;            // 贡献求和",
            "}"
        ]},
    display:{
        description:"先在线性 HDR 空间内完成反射和叠加，再使用 Tone Mapping 压缩高亮，最后做 Gamma 显示编码。关闭任一步观察其视觉影响。",
        lines:[
            "vec3 ambient=vec3(.03)*albedo*ao;      // 暂时的 Ambient 近似",
            "vec3 hdr=ambient+Lo;                   // 线性光照（可 > 1）",
            "vec3 mapped=hdr/(hdr+vec3(1.0));       // Reinhard tone mapping",
            "mapped=pow(mapped,vec3(1.0/2.2));      // Gamma 编码",
            "FragColor=vec4(mapped,1.0);           // 最终显示到屏幕"
        ]}
};
const codeTabs=[...document.querySelectorAll("[data-code]")];
function showCode(key){
    const e=codeStages[key];if(!e)return;
    document.getElementById("code-desc").textContent=e.description;
    document.getElementById("code-sample").textContent=e.lines.join("\n");
    codeTabs.forEach(btn=>btn.classList.toggle("active",btn.dataset.code===key));
}
codeTabs.forEach(btn=>btn.onclick=()=>showCode(btn.dataset.code));
showCode("cpu");

// Guided presets provide a reproducible starting point for each experiment.
function setSlider(id,value){const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event("input"));}
function setToggle(id,checked){const el=document.getElementById(id);el.checked=checked;el.dispatchEvent(new Event("change"));}
function setMaterial(value){materialMode.value=value;materialMode.dispatchEvent(new Event("change"));}
function selectView(value){const button=tabs.find(b=>b.dataset.view===value);if(button)button.click();}
document.getElementById("apply-experiment").onclick=()=>{
    const mode=document.getElementById("experiment").value;
    document.getElementById("reset").click();
    if(mode==="textured"||mode==="normal"){
        setMaterial("textured");setToggle("focus",true);setSlider("tile",4);
    }
    if(mode==="normal"){
        setSlider("normal-strength",2);
        selectView("texNormal");
        showCode("normal");
    }
    if(mode==="single"){
        setToggle("focus",true);
        setSlider("metallic",.2);setSlider("roughness",.35);
        for(let i=1;i<4;i++)setToggle("light-"+i,false);
        selectView("specular");showCode("lights");
    }
    if(mode==="hdr"){
        setToggle("focus",true);setSlider("intensity",2);
        setToggle("tone",false);showCode("display");
    }
    if(mode==="textured"){selectView("final");showCode("texture");}
    if(mode==="official"){selectView("final");showCode("cpu");}
};
document.getElementById("reset").onclick=()=>{
    rowSel.value="-1";colSel.value="-1";state.row=-1;state.col=-1;
    for(const [id,value] of [["metallic",".5"],["roughness",".5"],["ao","1"],["intensity","1"]]){
        const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event("input"));
    }
    const color=document.getElementById("albedo");color.value="#bc0000";color.dispatchEvent(new Event("input"));
    materialMode.value="uniform";materialMode.dispatchEvent(new Event("change"));
    focus.checked=false;focus.dispatchEvent(new Event("change"));
    for(const name of textureNames){
        const box=document.getElementById("map-"+name);
        box.checked=true;box.dispatchEvent(new Event("change"));
    }
    for(const id of ["tone","gamma"]){document.getElementById(id).checked=true;document.getElementById(id).dispatchEvent(new Event("change"));}
    for(let i=0;i<4;i++){const box=document.getElementById("light-"+i);box.checked=true;box.dispatchEvent(new Event("change"));}
    for(const [id,value] of [["normal-strength",1],["tile",3]]){
        const box=document.getElementById(id);box.value=value;box.dispatchEvent(new Event("input"));
    }
    tabs[0].click();
};
gl.enable(gl.DEPTH_TEST);
gl.depthFunc(gl.LESS);
gl.disable(gl.CULL_FACE);
gl.clearColor(0.02,0.025,0.04,1);

function render(){
    const cssW=canvas.clientWidth,cssH=canvas.clientHeight;
    // Render at device pixel ratio while capping resolution for affordable laptop GPUs.
    const ratio=Math.min(window.devicePixelRatio||1,1.5);
    const w=Math.max(1,Math.floor(cssW*ratio)),h=Math.max(1,Math.floor(cssH*ratio));
    if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
    gl.viewport(0,0,w,h);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    const eye=[Math.sin(yaw)*Math.cos(pitch)*distance,Math.sin(pitch)*distance,Math.cos(yaw)*Math.cos(pitch)*distance];
    const vp=mul(perspective(Math.PI/4,w/h,0.1,100),lookAt(eye,[0,0,0],[0,1,0]));
    gl.useProgram(program);gl.bindVertexArray(sphere.vao);
    gl.uniformMatrix4fv(u.vp,false,vp);
    gl.uniform3fv(u.camera,eye);
    gl.uniform3fv(u.albedo,state.albedo);
    gl.uniform1f(u.ao,state.ao);
    gl.uniform1f(u.intensity,state.intensity);
    gl.uniform1i(u.mode,viewMode);
    gl.uniform1i(u.textured,state.textured?1:0);
    gl.uniform3f(u.useMap,+state.maps.albedo,+state.maps.metallic,+state.maps.roughness);
    gl.uniform2f(u.useOther,+state.maps.normal,+state.maps.ao);
    gl.uniform1f(u.normalStrength,state.normalStrength);
    gl.uniform1f(u.tile,state.tile);
    gl.uniform1f(u.tone,+state.tone);gl.uniform1f(u.gamma,+state.gamma);
    gl.uniform1fv(u.enabledLights,new Float32Array(state.lights));
    // Explicitly restore the 5 texture unit bindings for all shader samplers.
    textureNames.forEach((name,i)=>{gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,maps[name]);});
    lights.forEach((p,i)=>{gl.uniform3fv(u.lights[i],p);gl.uniform3fv(u.colors[i],lightColor);});
    gl.uniform1i(u.lamp,0);gl.uniform1f(u.scale,1);

    // LearnOpenGL's 7x7 sphere layout: metallic varies per row; roughness per column.
    // clamp roughness to .05 to avoid an ideal-mirror singularity.
    if(state.focus) {
        // Focus mode: single large sphere to inspect fine material details.
        gl.uniform1f(u.scale,3.0);
        gl.uniform1f(u.metal,state.metal);
        gl.uniform1f(u.rough,state.rough);
        gl.uniform3f(u.offset,0,0,0);
        gl.drawElements(gl.TRIANGLES,sphere.count,gl.UNSIGNED_SHORT,0);
    } else {
        // Official 7x7 grid: row metallic and column roughness.
        for(let row=0;row<7;row++)for(let col=0;col<7;col++){
            const metallic=state.row===row?state.metal:row/7;
            const roughness=state.col===col?state.rough:Math.max(col/7,0.05);
            gl.uniform1f(u.metal,metallic);
            gl.uniform1f(u.rough,roughness);
            gl.uniform3f(u.offset,(col-3)*2.5,(row-3)*2.5,0);
            gl.drawElements(gl.TRIANGLES,sphere.count,gl.UNSIGNED_SHORT,0);
        }
    }
    // Four emissive light marker spheres (only if in final view).
    if(viewMode===0){
        gl.uniform1i(u.lamp,1);gl.uniform1f(u.scale,0.5);
        for(const p of lights){gl.uniform3fv(u.offset,p);gl.drawElements(gl.TRIANGLES,sphere.count,gl.UNSIGNED_SHORT,0);}
    }
    gl.bindVertexArray(null);
    requestAnimationFrame(render);
}
status.textContent="WebGL2 · PBR Uniform / Textured · 四点光源";
requestAnimationFrame(render);
})();