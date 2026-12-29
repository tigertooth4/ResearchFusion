// CAS 产物：OpenSCAD 导出的 STL 三维查看器。
// 按顶层 color() 的命名约定给多部件着色（model-1-ff0000.stl / model-2-red.stl），
// 所有部件共用一个包围盒归一化，旋转模式下仍保持相对位置。
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

export interface StlPart {
  name: string;
  url: string;
}

function colorFromName(name: string): string {
  const m = name.match(/^model-\d+-(.+)\.stl$/i);
  const raw = m?.[1] ?? "";
  if (/^[0-9a-f]{6}$/i.test(raw)) return `#${raw}`;
  if (raw && raw !== "default" && typeof CSS !== "undefined" && CSS.supports("color", raw)) return raw;
  return "#6f7df8";
}

function decodeDataUrl(url: string): ArrayBuffer {
  const base64 = url.slice(url.indexOf(",") + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export default function StlViewer({ parts, height = 320 }: { parts: StlPart[]; height?: number }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const key = parts.map((p) => p.url).join("\n");

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    setError("");
    let disposed = false;
    let renderer: THREE.WebGLRenderer | null = null;
    let controls: OrbitControls | null = null;
    let raf = 0;
    let ro: ResizeObserver | null = null;
    let geometries: THREE.BufferGeometry[] = [];
    let materials: THREE.Material[] = [];

    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(Math.max(1, mount.clientWidth), height);
      mount.appendChild(renderer.domElement);
      renderer.domElement.setAttribute("aria-label", "OpenSCAD STL 三维模型");

      const scene = new THREE.Scene();
      const css = getComputedStyle(mount);
      const bg = css.getPropertyValue("--rf-color-surface-soft").trim() || "#f6f5f4";
      const muted = css.getPropertyValue("--rf-color-hairline-strong").trim() || "#a6a39d";
      scene.background = new THREE.Color(bg);
      scene.add(new THREE.AmbientLight(0xffffff, 1.4));
      const light = new THREE.DirectionalLight(0xffffff, 2.2);
      light.position.set(8, 14, 9);
      scene.add(light);
      const light2 = new THREE.DirectionalLight(0xb9c8ff, 0.9);
      light2.position.set(-9, -7, -12);
      scene.add(light2);

      const camera = new THREE.PerspectiveCamera(42, Math.max(1, mount.clientWidth) / height, 0.1, 2000);
      camera.position.set(43, 35, 58);
      controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.minDistance = 6;
      controls.maxDistance = 500;
      controls.target.set(0, 0, 0);

      const grid = new THREE.GridHelper(64, 16, muted, muted);
      const gm = grid.material as THREE.Material;
      gm.transparent = true;
      gm.opacity = 0.18;
      scene.add(grid);

      const loader = new STLLoader();
      const parsed = parts.map((part) => {
        const geometry = loader.parse(decodeDataUrl(part.url));
        geometry.computeBoundingBox();
        geometries.push(geometry);
        return { geometry, name: part.name };
      });

      const box = new THREE.Box3();
      for (const { geometry } of parsed) {
        if (geometry.boundingBox) box.union(geometry.boundingBox);
      }
      if (!parsed.length || box.isEmpty()) throw new Error("没有可显示的 STL 几何体");
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);
      const scale = 48 / Math.max(size.x, size.y, size.z, 1e-6);

      for (const { geometry, name } of parsed) {
        geometry.translate(-center.x, -center.y, -center.z);
        geometry.scale(scale, scale, scale);
        geometry.computeVertexNormals();
        const material = new THREE.MeshStandardMaterial({
          color: colorFromName(name),
          roughness: 0.55,
          metalness: 0.12,
          side: THREE.DoubleSide,
        });
        materials.push(material);
        scene.add(new THREE.Mesh(geometry, material));
      }

      const resize = () => {
        if (disposed || !renderer || !mount) return;
        const w = Math.max(1, mount.clientWidth);
        camera.aspect = w / height;
        camera.updateProjectionMatrix();
        renderer.setSize(w, height);
      };
      ro = new ResizeObserver(resize);
      ro.observe(mount);

      const tick = () => {
        if (disposed) return;
        raf = requestAnimationFrame(tick);
        controls?.update();
        renderer?.render(scene, camera);
      };
      tick();

      return () => {
        disposed = true;
        cancelAnimationFrame(raf);
        ro?.disconnect();
        controls?.dispose();
        for (const g of geometries) g.dispose();
        for (const m of materials) m.dispose();
        renderer?.dispose();
        renderer?.domElement.remove();
        geometries = [];
        materials = [];
      };
    } catch (e) {
      if (renderer) {
        renderer.dispose();
        renderer.domElement.remove();
      }
      setError(e instanceof Error ? e.message : String(e));
      return () => {
        disposed = true;
        cancelAnimationFrame(raf);
        ro?.disconnect();
        controls?.dispose();
        for (const g of geometries) g.dispose();
        for (const m of materials) m.dispose();
      };
    }
  }, [key, height]);

  return (
    <div className="cas-stl-viewer-wrap">
      {error ? (
        <div className="cas-stl-error">STL 无法显示：{error}</div>
      ) : (
        <div ref={mountRef} className="cas-stl-viewer" style={{ height }} />
      )}
      <div className="cas-stl-hint">拖拽旋转 · 滚轮缩放</div>
    </div>
  );
}
