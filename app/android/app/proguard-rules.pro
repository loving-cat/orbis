# ML Kit 从合并后的 Manifest 反射创建注册器。R8 完整模式只保留类名时会移除无参构造器。
# 只保留组件发现入口，扫码实现和其余依赖继续参与优化。
-keep,allowoptimization class com.google.mlkit.** implements com.google.firebase.components.ComponentRegistrar {
    public <init>();
}
