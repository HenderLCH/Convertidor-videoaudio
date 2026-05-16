import { Stars } from '@react-three/drei'
import { Canvas, useFrame } from '@react-three/fiber'
import { useRef } from 'react'
import type { Mesh } from 'three'

function Ribbon() {
  const ref = useRef<Mesh>(null)
  useFrame((_, delta) => {
    const m = ref.current
    if (!m) return
    m.rotation.x += delta * 0.11
    m.rotation.y += delta * 0.17
  })
  return (
    <mesh ref={ref}>
      <torusKnotGeometry args={[1.35, 0.38, 160, 18]} />
      <meshStandardMaterial
        color="#6366f1"
        emissive="#312e81"
        emissiveIntensity={0.35}
        metalness={0.4}
        roughness={0.35}
        wireframe
        transparent
        opacity={0.22}
      />
    </mesh>
  )
}

export function SceneBackground() {
  return (
    <div className="pointer-events-none fixed inset-0 -z-10">
      <Canvas
        camera={{ position: [0, 0, 7.5], fov: 50 }}
        dpr={[1, 2]}
        gl={{ antialias: true, alpha: true }}
      >
        <color attach="background" args={['#020617']} />
        <ambientLight intensity={0.22} />
        <pointLight position={[6, 8, 6]} intensity={1.05} color="#a5b4fc" />
        <pointLight position={[-8, -4, -2]} intensity={0.45} color="#22d3ee" />
        <Stars radius={60} depth={28} count={4200} factor={2.2} saturation={0} fade speed={0.35} />
        <Ribbon />
      </Canvas>
    </div>
  )
}
