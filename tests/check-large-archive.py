import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    assert len(archive.namelist()) == 269
    playlist = archive.read('playlist.m3u8').decode('utf-8')
    assert playlist.count('\n#EXT-X-DISCONTINUITY\n') == 1
    assert 'http' not in playlist
    total = 0
    for index in range(267):
        # zipfile checks the CRC on every complete read; compare all bytes too.
        actual = archive.read(f'media/segment-{index+1:05}.ts')
        expected = bytearray([13]) * (188 * 11360)
        expected[::188] = bytes([71]) * 11360
        expected[1] = index % 251 + 1
        assert actual == expected
        total += len(actual)
    assert total == 570226560
    print(f'Independent Python ZIP64/CRC validation: {total} media bytes verified')
