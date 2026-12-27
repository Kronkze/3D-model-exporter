// OBJExporter - Three.js exporter for OBJ format
// This is a simplified adapter - uses the page's Three.js instance

(function() {
  'use strict';

  function transformPoint(x, y, z, matrixWorld) {
    const e = matrixWorld && matrixWorld.elements;
    if (!e || e.length < 16) return [x, y, z];
    const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
    return [
      (e[0] * x + e[4] * y + e[8] * z + e[12]) * w,
      (e[1] * x + e[5] * y + e[9] * z + e[13]) * w,
      (e[2] * x + e[6] * y + e[10] * z + e[14]) * w
    ];
  }

  function transformNormal(nx, ny, nz, matrixWorld) {
    const e = matrixWorld && matrixWorld.elements;
    let x = nx, y = ny, z = nz;
    if (e && e.length >= 16) {
      x = e[0] * nx + e[4] * ny + e[8] * nz;
      y = e[1] * nx + e[5] * ny + e[9] * nz;
      z = e[2] * nx + e[6] * ny + e[10] * nz;
    }
    const len = Math.hypot(x, y, z) || 1;
    return [x / len, y / len, z / len];
  }

  /**
   * OBJExporter - Export Three.js scenes/objects to OBJ format
   * Works both with global `window.THREE` and bundled/ES-module Three.js scenes.
   */
  class OBJExporter {
    parse(object) {
      let output = '';

      let indexVertex = 0;
      let indexVertexUvs = 0;
      let indexNormals = 0;

      const hasThreeMath = typeof THREE !== 'undefined' && THREE.Vector3 && THREE.Vector2 && THREE.Matrix3;
      const vertex = hasThreeMath ? new THREE.Vector3() : null;
      const normal = hasThreeMath ? new THREE.Vector3() : null;
      const uv = hasThreeMath ? new THREE.Vector2() : null;

      output += '# Exported by 3D Model Exporter\n';
      output += '# www.3dmodelexporter.extension\n\n';

      object.traverse((child) => {
        if (child.isMesh) {
          const mesh = child;
          const geometry = mesh.geometry;

          if (!geometry || !geometry.attributes) return;

          const vertices = geometry.attributes.position;
          const normals = geometry.attributes.normal;
          const uvs = geometry.attributes.uv;
          const indices = geometry.index;

          output += `o ${mesh.name || 'mesh'}\n`;

          // Vertices
          if (vertices) {
            for (let i = 0; i < vertices.count; i++) {
              if (hasThreeMath && mesh.matrixWorld) {
                vertex.fromBufferAttribute(vertices, i);
                vertex.applyMatrix4(mesh.matrixWorld);
                output += `v ${vertex.x} ${vertex.y} ${vertex.z}\n`;
              } else {
                const [vx, vy, vz] = transformPoint(
                  vertices.getX(i),
                  vertices.getY(i),
                  vertices.getZ(i),
                  mesh.matrixWorld
                );
                output += `v ${vx} ${vy} ${vz}\n`;
              }
            }
          }

          // UVs
          if (uvs) {
            for (let i = 0; i < uvs.count; i++) {
              if (hasThreeMath) {
                uv.fromBufferAttribute(uvs, i);
                output += `vt ${uv.x} ${uv.y}\n`;
              } else {
                output += `vt ${uvs.getX(i)} ${uvs.getY(i)}\n`;
              }
            }
          }

          // Normals
          if (normals) {
            const normalMatrix = hasThreeMath && mesh.matrixWorld
              ? new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld)
              : null;

            for (let i = 0; i < normals.count; i++) {
              if (normalMatrix) {
                normal.fromBufferAttribute(normals, i);
                normal.applyMatrix3(normalMatrix).normalize();
                output += `vn ${normal.x} ${normal.y} ${normal.z}\n`;
              } else {
                const [nx, ny, nz] = transformNormal(
                  normals.getX(i),
                  normals.getY(i),
                  normals.getZ(i),
                  mesh.matrixWorld
                );
                output += `vn ${nx} ${ny} ${nz}\n`;
              }
            }
          }
          
          // Faces
          if (indices) {
            for (let i = 0; i < indices.count; i += 3) {
              const a = indices.getX(i) + 1 + indexVertex;
              const b = indices.getX(i + 1) + 1 + indexVertex;
              const c = indices.getX(i + 2) + 1 + indexVertex;
              
              if (uvs && normals) {
                const uvA = indices.getX(i) + 1 + indexVertexUvs;
                const uvB = indices.getX(i + 1) + 1 + indexVertexUvs;
                const uvC = indices.getX(i + 2) + 1 + indexVertexUvs;
                
                const nA = indices.getX(i) + 1 + indexNormals;
                const nB = indices.getX(i + 1) + 1 + indexNormals;
                const nC = indices.getX(i + 2) + 1 + indexNormals;
                
                output += `f ${a}/${uvA}/${nA} ${b}/${uvB}/${nB} ${c}/${uvC}/${nC}\n`;
              } else if (uvs) {
                const uvA = indices.getX(i) + 1 + indexVertexUvs;
                const uvB = indices.getX(i + 1) + 1 + indexVertexUvs;
                const uvC = indices.getX(i + 2) + 1 + indexVertexUvs;
                
                output += `f ${a}/${uvA} ${b}/${uvB} ${c}/${uvC}\n`;
              } else if (normals) {
                const nA = indices.getX(i) + 1 + indexNormals;
                const nB = indices.getX(i + 1) + 1 + indexNormals;
                const nC = indices.getX(i + 2) + 1 + indexNormals;
                
                output += `f ${a}//${nA} ${b}//${nB} ${c}//${nC}\n`;
              } else {
                output += `f ${a} ${b} ${c}\n`;
              }
            }
          } else if (vertices) {
            // Non-indexed geometry
            for (let i = 0; i < vertices.count; i += 3) {
              const a = i + 1 + indexVertex;
              const b = i + 2 + indexVertex;
              const c = i + 3 + indexVertex;
              
              if (uvs && normals) {
                const uvA = i + 1 + indexVertexUvs;
                const uvB = i + 2 + indexVertexUvs;
                const uvC = i + 3 + indexVertexUvs;
                
                const nA = i + 1 + indexNormals;
                const nB = i + 2 + indexNormals;
                const nC = i + 3 + indexNormals;
                
                output += `f ${a}/${uvA}/${nA} ${b}/${uvB}/${nB} ${c}/${uvC}/${nC}\n`;
              } else if (uvs) {
                const uvA = i + 1 + indexVertexUvs;
                const uvB = i + 2 + indexVertexUvs;
                const uvC = i + 3 + indexVertexUvs;
                
                output += `f ${a}/${uvA} ${b}/${uvB} ${c}/${uvC}\n`;
              } else if (normals) {
                const nA = i + 1 + indexNormals;
                const nB = i + 2 + indexNormals;
                const nC = i + 3 + indexNormals;
                
                output += `f ${a}//${nA} ${b}//${nB} ${c}//${nC}\n`;
              } else {
                output += `f ${a} ${b} ${c}\n`;
              }
            }
          }
          
          // Update indices
          if (vertices) indexVertex += vertices.count;
          if (uvs) indexVertexUvs += uvs.count;
          if (normals) indexNormals += normals.count;
          
          output += '\n';
        }
      });
      
      return output;
    }
  }

  // Export to global scope (and THREE namespace when present)
  window.OBJExporter = OBJExporter;
  if (typeof THREE !== 'undefined' && THREE) {
    THREE.OBJExporter = OBJExporter;
  }

  console.log('[3D Model Exporter] OBJExporter loaded');
})();
