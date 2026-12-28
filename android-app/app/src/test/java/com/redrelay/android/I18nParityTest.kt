package com.redrelay.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

class I18nParityTest {
    private val requiredDirs = listOf(
        "values",
        "values-hi",
        "values-es",
        "values-fr",
        "values-de",
        "values-pt",
        "values-ar",
        "values-ja",
        "values-ko",
        "values-zh",
        "values-ru",
        "values-id",
        "values-tr",
        "values-sw"
    )

    private fun parseStrings(file: File): Map<String, String> {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = doc.getElementsByTagName("string")
        val out = linkedMapOf<String, String>()
        for (i in 0 until nodes.length) {
            val el = nodes.item(i)
            val name = el.attributes.getNamedItem("name")?.nodeValue ?: continue
            out[name] = el.textContent ?: ""
        }
        return out
    }

    @Test
    fun allFourteenLocalesHaveFullKeyParityAndNoEmptyTranslations() {
        val resRoot = listOf(
            File("src/main/res"),
            File("app/src/main/res")
        ).firstOrNull { it.exists() } ?: error("Could not locate src/main/res directory")

        val baseFile = File(resRoot, "values/strings.xml")
        assertTrue("Missing base values/strings.xml", baseFile.exists())
        val base = parseStrings(baseFile)
        assertTrue("Expected at least 20 strings in base strings.xml", base.size >= 20)

        for (dirName in requiredDirs) {
            val file = File(resRoot, "$dirName/strings.xml")
            assertTrue("Missing $dirName/strings.xml", file.exists())
            val localized = parseStrings(file)
            assertEquals("Key mismatch in $dirName/strings.xml", base.keys, localized.keys)
            for ((k, v) in localized) {
                assertFalse("Empty translation for $dirName:$k", v.trim().isEmpty())
            }
        }
    }
}
