package mcdl.core;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/**
 * 回归测试：{@link LauncherDirs#parseFolderEntry(String)} 必须吃掉其他启动器写的
 * 「名称&gt;路径」配置，而不是把 {@code >} 当路径字符丢给 {@code Paths.get}。
 *
 * <p>实测事故：PCL2 的「启动文件夹」是一个字典（名字 → 路径），写进
 * {@code HKCU\Software\PCL\LaunchFolders} / {@code Setup.ini} 的 {@code LaunchFolderSelect}
 * 时序列化成 {@code 名称>路径}。旧实现直接 {@code Paths.get(整条)}，在 Windows 上抛
 * {@code InvalidPathException}（{@code >} 是非法路径字符），整个 {@code --list-dirs}
 * 以退出码 1 结束，界面「扫描实例」整页报错。</p>
 *
 * <p>编译 + 运行（仓库根目录）：</p>
 * <pre>
 * cd mcdl
 * .\build.ps1
 * javac -encoding UTF-8 -cp build\classes -d build\tests tests\mcdl\core\LauncherDirsParseTest.java
 * java -Dfile.encoding=UTF-8 -cp "build\classes;build\tests" mcdl.core.LauncherDirsParseTest
 * </pre>
 */
public final class LauncherDirsParseTest {

    private static final List<String> failures = new ArrayList<>();
    private static int checks;

    public static void main(String[] args) {
        boolean windows = System.getProperty("os.name", "").toLowerCase(java.util.Locale.ROOT).contains("win");

        // 1. 事故原文：名称>路径
        expect("PCL>D:\\VMC2\\PCL\\PCL\\.minecraft", "D:\\VMC2\\PCL\\PCL\\.minecraft");

        // 2. 名称里也可能有 '>'，路径里不会有：取最后一段
        expect("A>B>C:\\Games\\.minecraft", "C:\\Games\\.minecraft");

        // 3. 首尾引号与空白要剥掉（PCL 有时把带空格的路径包在引号里）
        expect("  \"C:\\Games with space\\.minecraft\"  ", "C:\\Games with space\\.minecraft");

        // 4. 没有名称前缀的裸路径原样保留（旧行为不能退）
        expect("C:\\Users\\me\\AppData\\Roaming\\.minecraft", "C:\\Users\\me\\AppData\\Roaming\\.minecraft");

        // 5. 空值 / null / 只有名称没有路径 → null，不抛异常
        expectNull(null);
        expectNull("");
        expectNull("   ");
        expectNull("PCL>");
        expectNull("PCL>   ");

        // 6. 非法字符：必须被吞掉（返回 null），不能让异常冒到 --list-dirs
        expectNull("C:\\bad\u0000name\\.minecraft");
        if (windows) {
            expectNull("PCL>D:\\bad<path\\.minecraft");
            expectNull("D:\\bad|pipe\\.minecraft");
        }

        System.out.println("检查 " + checks + " 项，失败 " + failures.size() + " 项");
        for (String failure : failures) {
            System.out.println("  ✖ " + failure);
        }
        if (!failures.isEmpty()) {
            System.exit(1);
        }
        System.out.println("OK: parseFolderEntry 容错符合预期");
    }

    private static void expect(String raw, String want) {
        checks++;
        Path got = LauncherDirs.parseFolderEntry(raw);
        if (got == null) {
            failures.add("parseFolderEntry(" + quote(raw) + ") 返回 null，期望 " + quote(want));
            return;
        }
        if (!got.toString().equals(want)) {
            failures.add("parseFolderEntry(" + quote(raw) + ") = " + quote(got.toString())
                    + "，期望 " + quote(want));
        }
    }

    private static void expectNull(String raw) {
        checks++;
        Path got = LauncherDirs.parseFolderEntry(raw);
        if (got != null) {
            failures.add("parseFolderEntry(" + quote(raw) + ") = " + quote(got.toString()) + "，期望 null");
        }
    }

    private static String quote(String value) {
        return value == null ? "null" : "\"" + value + "\"";
    }
}
